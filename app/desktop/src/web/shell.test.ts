// The web app's half of the shell seam, with the browser faked: what each part does in place of the desktop's.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HubFrame } from "../shared/hub";
import type { ConnectionEvents, Transport } from "../main/hub/link";
import { createWebShell, followBrowser, frameUrl, type WebDeps } from "./shell";
import { type WebSession } from "./session";
import { clearAccount } from "./cache";
import { createDataLayer } from "../renderer/src/data/queries";
import { snapshot } from "../renderer/src/data/fixtures.test-util";

const ORIGIN = "https://app.fleetd.dev";
const SESSION: WebSession = {
  email: "lea@example.com",
  teams: [
    { id: "3f2b9c1e-0000-4000-8000-000000000001", name: "acme", url: "https://acme.fleetd.dev" },
    { id: "9a8b7c6d-0000-4000-8000-000000000002", name: "side", url: "https://side.fleetd.dev" },
  ],
  invitations: [],
  removed: [],
};
const ACME = "3f2b9c1e00004000";

interface Call {
  readonly path: string;
  readonly init: RequestInit | undefined;
}

/** The browser's cookies under a sign-in with this word (session.ts markOf). */
const markCookie = (mark: string | undefined) => (mark === undefined ? "" : `__Host-fleetd_web_mark=${mark}`);

/**
 * A fleetd cloud on the other end of fetch and the socket: records what the page asks, answers as told. `stored` is
 * this browser's localStorage, shared by the pages a test opens one after another.
 */
const setup = (
  answer: (path: string, init?: RequestInit) => Response | Promise<Response> = () => new Response(null, { status: 404 }),
  session: WebSession = SESSION,
  stored = new Map<string, string>(),
  /** The browser's storage quota, in characters: a write past it throws, as a full localStorage does. */
  quota = Infinity,
) => {
  const calls: Call[] = [];
  const sockets: Array<{ url: string; events: ConnectionEvents; sent: Array<Record<string, unknown>>; headers: Readonly<Record<string, string>> | undefined }> = [];
  const transport: Transport = (url, events, headers) => {
    const socket = { url, events, sent: [] as Array<Record<string, unknown>>, headers };
    sockets.push(socket);
    return { send: (text) => void socket.sent.push(JSON.parse(text) as Record<string, unknown>), ping: () => undefined, close: () => undefined };
  };
  const went: string[] = [];
  const opened: string[] = [];
  const saved: Array<{ name: string; blob: Blob }> = [];
  let blocked = false;
  const leaving: Array<() => void> = [];
  const jar = { cookies: markCookie(session.mark) };
  const deps: WebDeps = {
    fetch: (path, init) => {
      calls.push({ path, init });
      return Promise.resolve(answer(path, init));
    },
    transport,
    origin: ORIGIN,
    here: () => "/#/settings/general",
    go: (path) => void went.push(path),
    reload: () => void went.push("reload"),
    open: (url) => {
      opened.push(url);
      return blocked ? null : ({} as Window);
    },
    copy: () => Promise.resolve(),
    save: (name, blob) => void saved.push({ name, blob }),
    saveUrl: (url) => void saved.push({ name: url, blob: new Blob() }),
    copyImage: () => Promise.resolve(),
    notify: () => Promise.resolve(true),
    setTitle: () => undefined,
    random: (n) => new Uint8Array(n).fill(0xab),
    cookies: () => jar.cookies,
    storage: {
      getItem: (k) => stored.get(k) ?? null,
      setItem: (k, v) => {
        const used = [...stored].reduce((n, [key, value]) => n + (key === k ? 0 : key.length + value.length), 0);
        if (used + k.length + v.length > quota) throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
        stored.set(k, v);
      },
      removeItem: (k) => void stored.delete(k),
      key: (i) => [...stored.keys()][i] ?? null,
      get length() {
        return stored.size;
      },
    },
    leaving: (run) => void leaving.push(run),
    platform: "darwin",
    version: "test",
  };
  const { api, hubs } = createWebShell(session, deps);
  /** The page goes (pagehide): what it was asked to run on its way out runs, in the order asked. */
  const leave = () => leaving.forEach((run) => run());
  return { api, hubs, calls, sockets, went, opened, saved, stored, storage: deps.storage, leave, jar, block: () => (blocked = true) };
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const header = (init: RequestInit | undefined, name: string) => new Headers(init?.headers).get(name);

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("the web shell", () => {
  it("clears what was kept once the account has left a team, and when another account signs in", async () => {
    const stored = new Map<string, string>();
    const first = setup(undefined, SESSION, stored);
    await first.api.hub.cache.write(ACME, "acme's");
    await first.api.hub.cache.write("9a8b7c6d00004000", "side's");
    const left = setup(undefined, { ...SESSION, teams: SESSION.teams.slice(0, 1) }, stored);
    expect(await left.api.hub.cache.read(ACME)).toBeNull();
    expect([...stored.values()]).not.toContain("side's");
    await left.api.hub.cache.write(ACME, "acme's");
    const other = setup(undefined, { ...SESSION, email: "sam@example.com" }, stored);
    expect(await other.api.hub.cache.read(ACME)).toBeNull();
    expect([...stored.values()]).not.toContain("acme's");
  });

  /**
   * A page with a message written before the workspace says who is signed in, `between`, and then `me` named: on
   * connecting, or by an `older` workspace only when asked. `kept`: what its copy has waiting, and `first`: run before it is written.
   */
  const early = async (
    stored: Map<string, string>,
    between: (page: ReturnType<typeof setup>) => void,
    me: string,
    { session = SESSION, kept = {}, first, older = false }: { session?: WebSession; kept?: object; first?: (page: ReturnType<typeof setup>) => void; older?: boolean } = {},
  ) => {
    const page = setup(undefined, session, stored);
    const project = "devbox/storefront";
    const snap = snapshot(1) as Extract<HubFrame, { t: "snapshot" }>;
    await page.api.hub.cache.write(ACME, JSON.stringify({ version: 1, hub: "https://acme.fleetd.dev", asOf: "2026-01-01T00:00:00Z", projects: snap.snapshot.projects, chatStates: [], chats: [], sends: {}, ...kept }));
    const hub = page.hubs[0];
    if (hub === undefined) throw new Error("no workspace");
    const layer = createDataLayer({
      subscribe: (l) => hub.subscribe(l),
      call: (tool, input) => hub.call({ tool, input } as Parameters<typeof hub.call>[0]),
      chat: () => Promise.resolve(),
      focus: () => Promise.resolve(),
      resync: () => Promise.resolve(),
      cache: { read: () => page.api.hub.cache.read(ACME), write: () => Promise.resolve() },
    });
    const stop = layer.start();
    await vi.advanceTimersByTimeAsync(10);
    first?.(page);
    await vi.advanceTimersByTimeAsync(10);
    void layer.chat.send(project, { text: "from lea" }, "c1");
    between(page);
    // Past the wait for the next try, where the link had gone.
    await vi.advanceTimersByTimeAsync(first === undefined ? 0 : 9_000);
    const socket = page.sockets.filter((x) => x.url === page.sockets[0]?.url).at(-1);
    const calls = (tool: string) => (socket?.sent ?? []).filter((c) => c["tool"] === tool);
    const answer = async (tool: string, output: object) => {
      socket?.events.onText(JSON.stringify({ t: "result", id: calls(tool).at(-1)?.["id"], output }));
      await vi.advanceTimersByTimeAsync(10);
    };
    socket?.events.onOpen();
    socket?.events.onText(JSON.stringify({ t: "ready", protocol: 1, ...(older ? {} : { me }) }));
    socket?.events.onText(JSON.stringify({ t: "snapshot", ...snap.snapshot }));
    await vi.advanceTimersByTimeAsync(10);
    if (older) {
      await answer("hub_info", { me: { personId: me } });
      await answer("chat_send", { message: { messageId: "M1", seq: 1 } });
    }
    const rows = layer.store.getState().chatSends[project] ?? [];
    stop();
    return { sent: calls("chat_send").map((c) => c["input"]), by: rows.map((r) => r.by) };
  };

  it("sends a message written before the workspace said who is signed in, as them", async () => {
    expect(await early(new Map(), () => undefined, "p_lea")).toMatchObject({ sent: [{ text: "from lea", by: "p_lea" }], by: ["p_lea"] });
  });

  it("never sends it as another member, once another tab has signed out or signed someone else in", async () => {
    const nobodys = { sent: [], by: [""] };
    expect(await early(new Map(), (page) => clearAccount(page.storage), "p_sam")).toEqual(nobodys);
    expect(await early(new Map(), (page) => setup(undefined, { ...SESSION, email: "sam@example.com" }, page.stored), "p_sam")).toEqual(nobodys);
  });

  it("nor once the browser carries another sign-in than the page's, before it is written or since", async () => {
    const session = { ...SESSION, mark: "lealealealealea1" };
    const signedIn = (page: ReturnType<typeof setup>) => void (page.jar.cookies = markCookie("samsamsamsamsam2"));
    const dropped = (page: ReturnType<typeof setup>) => page.sockets[0]?.events.onClose(1006, "");
    const nobodys = { sent: [], by: [""] };
    expect(await early(new Map(), signedIn, "p_sam", { session })).toEqual(nobodys);
    expect(await early(new Map(), () => undefined, "p_sam", { session, first: (page) => (signedIn(page), dropped(page)) })).toEqual(nobodys);
    expect(await early(new Map(), () => undefined, "p_lea", { session, first: dropped })).toMatchObject({ sent: [{ text: "from lea", by: "p_lea" }] });
  });

  it("sends it after the one that waited since the sign-in before, where the workspace says who it is only when asked", async () => {
    const session = { ...SESSION, mark: "lealealealealea2" };
    const waiting = { text: "first", clientRequestId: "c0", attachments: [], at: "2026-01-01T00:00:00Z", by: "p_lea", state: { t: "queued" } };
    const kept = { me: "p_lea", key: "lea@example.com lealealealealea1", sends: { "devbox/storefront": [waiting] } };
    expect((await early(new Map(), () => undefined, "p_lea", { session, kept, older: true })).sent).toMatchObject([{ text: "first" }, { text: "from lea" }]);
  });

  /** What a page of Lea's keeps beside the cache: her unsent words, her chats' last lines, her own names, how it looks. */
  const LEAS = {
    "fleetd.drafts.v1": JSON.stringify({ "devbox/shop": { text: "lea's unsent words" } }),
    "fleetd.sidebarLatest": JSON.stringify({ [ACME]: { "devbox/shop": "the last line of lea's chat" } }),
    "fleetd.sidebarPins": JSON.stringify({ [ACME]: ["devbox/shop"] }),
    "fleetd.web.teams": JSON.stringify({ [SESSION.teams[0]?.id ?? ""]: { label: "lea's own name" } }),
    "fleetd.kept.by.a.later.build": "lea's too",
    "fleetd.theme": "dark",
    "fleetd.sidebar.width": "280",
  };
  const LOOKS = ["fleetd.sidebar.width", "fleetd.theme"];
  const keptKeys = (stored: Map<string, string>) => [...stored.keys()].filter((k) => !k.startsWith("fleetd.web.cache")).sort();
  /** Lea's page, open for a while: it has written what it keeps. */
  const leasPage = (stored: Map<string, string>, answer?: Parameters<typeof setup>[0]) => {
    const page = setup(answer, SESSION, stored);
    for (const [key, value] of Object.entries(LEAS)) stored.set(key, value);
    return page;
  };

  it("leaves nothing of the account at sign-out but how the app looks, whatever the page writes on its way out", async () => {
    const stored = new Map<string, string>();
    const t = leasPage(stored, () => new Response(null, { status: 204 }));
    // A page of hers opened again keeps it: it is Lea's.
    setup(undefined, SESSION, stored);
    expect(keptKeys(stored)).toEqual(Object.keys(LEAS).sort());
    await t.api.hub.cache.write(ACME, "acme's");
    await t.api.cloud.signOut();
    expect([...stored.keys()].sort()).toEqual(LOOKS);
    expect(stored.get("fleetd.theme")).toBe("dark");
    // The page is still there until the next one loads: the sidebar's timer and the composer write once more.
    stored.set("fleetd.sidebarLatest", LEAS["fleetd.sidebarLatest"]);
    stored.set("fleetd.drafts.v1", LEAS["fleetd.drafts.v1"]);
    t.leave();
    expect([...stored.keys()].sort()).toEqual(LOOKS);
  });

  it("shows a second person nothing the first kept here, in the same team and with no sign-out between them", async () => {
    const stored = new Map<string, string>();
    const lea = leasPage(stored);
    await lea.api.hub.cache.write(ACME, "acme's");
    // Sam's session replaces Lea's (signed in on the cloud's page): the app starts for Sam.
    const sam = setup(undefined, { ...SESSION, email: "sam@example.com" }, stored);
    expect(keptKeys(stored)).toEqual(LOOKS);
    expect((await sam.api.hubs.list()).map((h) => h.label)).toEqual(["acme", "side"]);
    expect(await sam.api.hub.cache.read(ACME)).toBeNull();
  });

  it("keeps a person's unsent words for them when their session ended by itself, and no chat; for anyone else they go", async () => {
    const stored = new Map<string, string>();
    const t = leasPage(stored, (path) => (path === "/web/session" ? new Response(null, { status: 401 }) : new Response(null, { status: 404 })));
    await t.api.hub.cache.write(ACME, "acme's");
    t.api.hub.subscribe(ACME, () => undefined);
    // The cloud ended the session and closed the team's socket: the page asks, and finds itself signed out.
    t.sockets[0]?.events.onClose(1006, "");
    await vi.waitFor(() => expect(t.went).toEqual(["reload"]));
    const waiting = ["fleetd.drafts.v1", "fleetd.sidebarPins", "fleetd.web.ended", "fleetd.web.teams", "fleetd.web.waits", ...LOOKS].sort();
    expect(keptKeys(stored)).toEqual(waiting);
    expect([...stored.values()].join()).not.toContain("acme's");
    // On its way out the page writes the chats' last lines again: they don't stay.
    stored.set("fleetd.sidebarLatest", LEAS["fleetd.sidebarLatest"]);
    t.leave();
    expect(keptKeys(stored)).toEqual(waiting);
    // Lea signs back in: her words are there. Sam, had he signed in instead, finds none of it.
    const again = new Map(stored);
    setup(undefined, SESSION, again);
    expect(again.get("fleetd.drafts.v1")).toBe(LEAS["fleetd.drafts.v1"]);
    setup(undefined, { ...SESSION, email: "sam@example.com" }, stored);
    expect(keptKeys(stored)).toEqual(LOOKS);
  });

  it("a workspace's company sign-in due again while the page is open: it starts again, not from what was kept, which stays", async () => {
    const stored = new Map<string, string>();
    const [acme, ...rest] = SESSION.teams;
    if (acme === undefined) throw new Error("no team");
    const t = setup(() => json({ email: SESSION.email, teams: rest, renew: [{ id: acme.id, name: acme.name }] }), SESSION, stored);
    await t.api.hub.cache.write(ACME, "acme's");
    stored.set("fleetd.web.cache.session", "{}");
    t.api.hub.subscribe(ACME, () => undefined);
    t.sockets[0]?.events.onClose(1006, "");
    await vi.waitFor(() => expect(t.went).toEqual(["reload"]));
    expect(stored.has("fleetd.web.cache.session")).toBe(false);
    // Not now: the others open. Then signed in again.
    setup(undefined, { ...SESSION, teams: rest, renew: [acme] }, stored);
    expect(await setup(undefined, SESSION, stored).api.hub.cache.read(ACME)).toBe("acme's");
  });

  it("clears the cache at sign-out, and a write on the way out (pagehide) doesn't bring it back", async () => {
    const stored = new Map<string, string>();
    const t = setup(() => new Response(null, { status: 204 }), SESSION, stored);
    await t.api.hub.cache.write(ACME, "acme's");
    await t.api.cloud.signOut();
    await t.api.hub.cache.write(ACME, "acme's, again");
    expect([...stored.keys()].filter((k) => k.startsWith("fleetd.web.cache"))).toEqual([]);
    expect(await setup(undefined, SESSION, stored).api.hub.cache.read(ACME)).toBeNull();
  });

  it("deletes the chat pictures' kept previews at sign-out", async () => {
    const deleteDatabase = vi.fn();
    vi.stubGlobal("indexedDB", { deleteDatabase });
    try {
      const t = setup(() => new Response(null, { status: 204 }), SESSION, new Map<string, string>());
      deleteDatabase.mockClear();
      await t.api.cloud.signOut();
      expect(deleteDatabase).toHaveBeenCalledWith("fleetd-previews");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps nothing from a tab still open after the account signed out in another, nor after another account signed in", async () => {
    const stored = new Map<string, string>();
    const cached = () => [...stored.keys()].filter((k) => k.startsWith("fleetd.web.cache"));
    const a = setup(() => new Response(null, { status: 204 }), SESSION, stored);
    const b = setup(undefined, SESSION, stored);
    await b.api.hub.cache.write(ACME, "lea's");
    await a.api.cloud.signOut();
    expect(cached()).toEqual([]);
    // B's link drops, then B closes: its writes find the cache no longer Lea's.
    await b.api.hub.cache.write(ACME, "lea's, again");
    expect(cached()).toEqual([]);
    // Sam signs in on this computer, in the same team, while B is still open: B neither writes into Sam's cache nor
    // reads it.
    const sam = setup(undefined, { ...SESSION, email: "sam@example.com" }, stored);
    await sam.api.hub.cache.write(ACME, "sam's");
    await b.api.hub.cache.write(ACME, "lea's, on the way out");
    expect(await b.api.hub.cache.read(ACME)).toBeNull();
    expect(await setup(undefined, { ...SESSION, email: "sam@example.com" }, stored).api.hub.cache.read(ACME)).toBe("sam's");
  });

  it("opens each team's socket on this origin, with no key: the cookie is the auth", () => {
    const { api, sockets } = setup();
    const frames: HubFrame[] = [];
    api.hub.subscribe(ACME, (f) => frames.push(f));
    expect(sockets.map((s) => s.url)).toEqual([`wss://app.fleetd.dev/t/${SESSION.teams[0]?.id ?? ""}/app`]);
    const socket = sockets[0];
    if (socket === undefined) throw new Error("no socket");
    socket.events.onOpen();
    expect(socket.sent[0]).toMatchObject({ t: "auth", key: "" });
    socket.events.onText(JSON.stringify({ t: "ready", protocol: 1 }));
    socket.events.onText(JSON.stringify({ t: "snapshot", cursor: 3, machines: [] }));
    expect(frames.map((f) => (f.t === "state" ? `state:${f.state.phase}` : f.t))).toEqual(["state:connecting", "state:live", "snapshot"]);
    // Named by the team's own address, as the screens show it, though dialled on this origin.
    expect(frames[0]).toMatchObject({ t: "state", state: { hub: "https://acme.fleetd.dev" } });
    // A second subscriber starts from the state, then a fresh snapshot of its own; the socket is the same.
    api.hub.subscribe(ACME, () => undefined);
    expect(sockets).toHaveLength(1);
  });

  it("has the team's own address frame a report, with the fence and its key, never this origin", async () => {
    const team = SESSION.teams[0]?.id ?? "";
    const { api, calls } = setup((path) => (path === `/t/${team}/web/frames` ? json({ url: "https://acme.fleetd.dev/frames/abc" }) : new Response(null, { status: 404 })));
    const framed = await api.artifactFrame("<!doctype html><p>hi</p>", ACME);
    expect(framed).toEqual({ url: "https://acme.fleetd.dev/frames/abc", key: "ab".repeat(16) });
    const posted = calls[0];
    expect(posted?.init?.method).toBe("POST");
    expect(header(posted?.init, "x-fleetd-web")).toBe("1");
    const body = typeof posted?.init?.body === "string" ? posted.init.body : "";
    expect(body).toMatch(/^<!doctype html><script>/u);
    expect(body).toContain(`key: "${"ab".repeat(16)}"`);
  });

  it("refuses a report frame the cloud would serve on the web app's own origin", async () => {
    const { api } = setup(() => json({ url: `${ORIGIN}/frames/abc` }));
    await expect(api.artifactFrame("<p>x</p>", ACME)).rejects.toThrow(/no address/u);
    expect(frameUrl({ url: "http://acme.fleetd.dev/frames/a" }, ORIGIN)).toBeNull();
    expect(frameUrl({ url: "javascript:alert(1)" }, ORIGIN)).toBeNull();
    expect(frameUrl({ url: "http://acme.localhost:4800/frames/a" }, "http://127.0.0.1:4800")).toBe("http://acme.localhost:4800/frames/a");
  });

  it("never shows or copies a vault value, and asks the hub nothing for it", async () => {
    const { api, sockets } = setup();
    expect(await api.vault.reveal(ACME, { itemId: "V1", label: "Amazon", fields: ["password"] })).toMatchObject({ ok: false, error: { code: "desktop_only" } });
    expect(await api.vault.copy(ACME, { itemId: "V1", label: "Amazon", field: "password" })).toMatchObject({ ok: false });
    expect(sockets).toHaveLength(0);
  });

  it("opens Origin's install in this tab through the selected team's web session", async () => {
    const url = "https://origin.example/install?state=once";
    const { api, calls, went } = setup(() => json({ url }));
    expect(await api.cloud.installHost(ACME, "origin")).toEqual({ ok: true });
    expect(calls[0]?.path).toBe(`/t/${SESSION.teams[0]?.id ?? ""}/hosts/v1/install`);
    expect(calls[0]?.init).toMatchObject({ method: "POST", credentials: "same-origin", body: JSON.stringify({ host: "origin" }) });
    expect(header(calls[0]?.init, "authorization")).toBeNull();
    expect(header(calls[0]?.init, "x-fleetd-web")).toBe("1");
    expect(went).toEqual([url]);
  });

  it("calls a team's invites on this origin with the cookie and the web header, never a key", async () => {
    const team = SESSION.teams[0]?.id ?? "";
    const { api, calls } = setup(() => json({ invites: [] }));
    expect(await api.cloud.invites(ACME)).toEqual({ ok: true, invites: [] });
    expect(calls[0]?.path).toBe(`/t/${team}/accounts/v1/invites`);
    expect(header(calls[0]?.init, "authorization")).toBeNull();
    expect(header(calls[0]?.init, "x-fleetd-web")).toBe("1");
    expect(calls[0]?.init?.credentials).toBe("same-origin");
  });

  const connected = () => {
    const t = setup();
    t.api.hub.subscribe(ACME, () => undefined);
    const socket = t.sockets[0];
    if (socket === undefined) throw new Error("no socket");
    socket.events.onOpen();
    socket.events.onText(JSON.stringify({ t: "ready", protocol: 1 }));
    socket.events.onText(JSON.stringify({ t: "snapshot", cursor: 1, machines: [] }));
    const asked = (tool: string) => socket.sent.find((f) => f["t"] === "call" && f["tool"] === tool)?.["id"];
    return { ...t, socket, asked };
  };
  const request = { projectRef: { machineId: "devbox", projectId: "p1" }, attachmentId: "F1" };

  it("saves a chat's file as a download from its pieces when the workspace gives no link, never opened in a tab of this origin", async () => {
    const t = connected();
    const heard: number[] = [];
    t.api.files.progress("x1", (done, total) => void heard.push(done / total));
    const opened = t.api.files.open(ACME, { ...request, transfer: "x1" });
    await vi.advanceTimersByTimeAsync(0);
    t.socket.events.onText(JSON.stringify({ t: "error", id: t.asked("attachment_link"), code: "not_found", message: "No tool attachment_link.", fix: "Use a tool name from the workspace's MCP tool list." }));
    await vi.advanceTimersByTimeAsync(0);
    t.socket.events.onText(JSON.stringify({ t: "result", id: t.asked("attachment_get"), output: { name: "report.pdf", mime: "application/pdf", bytes: 7, offset: 0, dataB64: "PHA+PC9wPg==" } }));
    expect(await opened).toEqual({ ok: true });
    expect(t.saved.map((s) => [s.name, s.blob.type])).toEqual([["report.pdf", "application/octet-stream"]]);
    expect(heard.at(-1)).toBe(1);
  });

  it("saves a report as a page any browser opens", async () => {
    const t = connected();
    expect(await t.api.files.saveReport({ title: "Autumn payments", html: "<!doctype html>£40", kind: "document" })).toEqual({ ok: true });
    expect(t.saved.map((s) => [s.name, s.blob.type])).toEqual([["Autumn payments.html", "text/html"]]);
  });

  it("saves a file a bot's page made as bytes only, never as a page of the app's own address", async () => {
    const t = connected();
    expect(await t.api.files.savePageFile({ name: "a/list.html", bytes: new TextEncoder().encode("<script>1</script>") })).toEqual({ ok: true });
    expect(t.saved.map((s) => [s.name, s.blob.type, s.blob.size])).toEqual([["a list.html", "application/octet-stream", 18]]);
  });

  it("pauses sleep polling while the tab is hidden and notifies hubs on visibility changes", () => {
    const shownCalls: boolean[] = [];
    const hubs = [{ woke: () => undefined, shown: (v: boolean) => void shownCalls.push(v), check: () => undefined, probe: () => undefined }] as unknown as Parameters<typeof followBrowser>[0];
    const docListeners = new Map<string, () => void>();
    const winListeners = new Map<string, () => void>();
    let visibilityState: DocumentVisibilityState = "visible";
    let ticks = 0;
    const target = {
      addEventListener: (ev: string, fn: () => void) => void winListeners.set(ev, fn),
      setInterval: (fn: () => void, ms?: number) =>
        globalThis.setInterval(() => {
          ticks++;
          fn();
        }, ms),
      clearInterval: (id: ReturnType<typeof setInterval>) => globalThis.clearInterval(id),
      document: {
        get visibilityState() {
          return visibilityState;
        },
        addEventListener: (ev: string, fn: () => void) => void docListeners.set(ev, fn),
      },
    } as unknown as Parameters<typeof followBrowser>[1];
    followBrowser(hubs, target);
    vi.advanceTimersByTime(10_000);
    expect(ticks).toBe(2); // 5 s interval while visible

    // Hide tab: timer stops completely (0 background ticks over 10 minutes).
    visibilityState = "hidden";
    docListeners.get("visibilitychange")?.();
    expect(shownCalls).toEqual([false]);
    const ticksBeforeHide = ticks;
    vi.advanceTimersByTime(600_000);
    expect(ticks).toBe(ticksBeforeHide);

    // Tab returns: notifies hubs and resumes visible timer.
    visibilityState = "visible";
    docListeners.get("visibilitychange")?.();
    expect(shownCalls).toEqual([false, true]);
    vi.advanceTimersByTime(5_000);
    expect(ticks).toBe(ticksBeforeHide + 1);
  });
});
