// The web app's half of the shell seam, with the browser faked: what each part does in place of the desktop's.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HubFrame } from "../shared/hub";
import type { ConnectionEvents, Transport } from "../main/hub/link";
import { createWebShell, followBrowser, followFreshBuild, frameUrl, NEEDS_DESKTOP, platformOf, SLEEP_GAP_MS, SLEEP_TICK_MS, socketUrl, type WebDeps } from "./shell";
import type { WebHub } from "./hub";
import { teamHubId, type WebSession } from "./session";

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
/** The cloud's answer to a member's rename (fleetd-cloud accounts: only an owner or admin renames a team). */
const memberRename = (path: string, init?: RequestInit) =>
  path.endsWith("/accounts/v1/team") && init?.method === "POST"
    ? Response.json({ code: "forbidden", message: "Only an owner or admin renames the workspace.", fix: "Ask an owner or admin of this workspace." }, { status: 403 })
    : new Response(null, { status: 404 });

interface Call {
  readonly path: string;
  readonly init: RequestInit | undefined;
}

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
    copyImage: () => Promise.resolve(),
    notify: () => Promise.resolve(true),
    setTitle: () => undefined,
    random: (n) => new Uint8Array(n).fill(0xab),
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
    platform: "darwin",
    version: "test",
  };
  const { api, hubs } = createWebShell(session, deps);
  return { api, hubs, calls, sockets, went, opened, saved, stored, block: () => (blocked = true) };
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
  it("says it is the web, with no fixture or vibrancy, and no cache before a visit kept one", async () => {
    const { api } = setup();
    expect(api.shell).toBe("web");
    expect(api.fixture).toBeNull();
    expect(api.vibrancy).toBe(false);
    expect(await api.hub.cache.read(ACME)).toBeNull();
  });

  it("keeps each team's offline cache in this browser, so the next visit shows the bot list before the socket is up", async () => {
    const stored = new Map<string, string>();
    const first = setup(undefined, SESSION, stored);
    await first.api.hub.cache.write(ACME, '{"projects":["acme"]}');
    await first.api.hub.cache.write("9a8b7c6d00004000", '{"projects":["side"]}');
    // Another page of the same account: each team reads its own.
    const again = setup(undefined, SESSION, stored);
    expect(await again.api.hub.cache.read(ACME)).toBe('{"projects":["acme"]}');
    expect(await again.api.hub.cache.read("9a8b7c6d00004000")).toBe('{"projects":["side"]}');
    expect(await again.api.hub.cache.read("0000000000000000")).toBeNull();
  });

  it("drops a team's cache once the account has left it, and every one when another account signs in", async () => {
    const stored = new Map<string, string>();
    const first = setup(undefined, SESSION, stored);
    await first.api.hub.cache.write(ACME, "acme's");
    await first.api.hub.cache.write("9a8b7c6d00004000", "side's");
    const left = setup(undefined, { ...SESSION, teams: SESSION.teams.slice(0, 1) }, stored);
    expect(await left.api.hub.cache.read(ACME)).toBe("acme's");
    expect([...stored.values()]).not.toContain("side's");
    const other = setup(undefined, { ...SESSION, email: "sam@example.com" }, stored);
    expect(await other.api.hub.cache.read(ACME)).toBeNull();
    expect([...stored.values()]).not.toContain("acme's");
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

  it("clears a cache the index no longer lists", async () => {
    const stored = new Map<string, string>([["fleetd.web.cache.3f2b9c1e-0000-4000-8000-000000000001", "left behind"]]);
    const t = setup(() => new Response(null, { status: 204 }), SESSION, stored);
    expect(await t.api.hub.cache.read(ACME)).toBeNull();
    expect([...stored.values()]).not.toContain("left behind");
  });

  it("never throws on a full storage: a team's cache that doesn't fit is dropped quietly, and names still save", async () => {
    const stored = new Map<string, string>();
    const t = setup(memberRename, SESSION, stored, 2_000);
    await t.api.hub.cache.write(ACME, "a".repeat(1_850));
    // Side's doesn't fit beside Acme's: dropped, and Acme's stays.
    await expect(t.api.hub.cache.write("9a8b7c6d00004000", "s".repeat(1_200))).resolves.toBeUndefined();
    expect(await t.api.hub.cache.read("9a8b7c6d00004000")).toBeNull();
    expect(await t.api.hub.cache.read(ACME)).toBe("a".repeat(1_850));
    // A new name doesn't fit either: the caches make room for it.
    expect(await t.api.hubs.update(ACME, { label: "Acme Inc", color: "green" })).toEqual({ ok: true });
    const names = JSON.parse(stored.get("fleetd.web.teams") ?? "{}") as Record<string, unknown>;
    expect(names[SESSION.teams[0]?.id ?? ""]).toMatchObject({ color: "green" });
    expect([...stored.keys()].filter((k) => k.startsWith("fleetd.web.cache"))).toEqual([]);
  });

  it("starts with the storage too full for the cache's own index: no cache, and the page goes on", async () => {
    const stored = new Map<string, string>([["someone.else", "x".repeat(1_000)]]);
    const t = setup(undefined, SESSION, stored, 1_000);
    expect(t.api.hubs.initial).toHaveLength(2);
    await t.api.hub.cache.write(ACME, "acme's");
    expect(await t.api.hub.cache.read(ACME)).toBeNull();
  });

  it("clears the cache when the page finds itself signed out", async () => {
    const stored = new Map<string, string>();
    const t = setup((path) => (path === "/web/session" ? new Response(null, { status: 401 }) : new Response(null, { status: 404 })), SESSION, stored);
    await t.api.hub.cache.write(ACME, "acme's");
    t.api.hub.subscribe(ACME, () => undefined);
    t.sockets[0]?.events.onClose(4401, "unauthorized");
    await vi.runAllTimersAsync();
    expect(t.went[0]).toBe("reload");
    expect([...stored.keys()].filter((k) => k.startsWith("fleetd.web.cache"))).toEqual([]);
  });

  it("lists the account's teams as cloud hubs, and keeps a member's new name and colour in this browser", async () => {
    const { api, stored } = setup(memberRename);
    expect(api.hubs.initial).toEqual([
      { id: ACME, label: "acme", cloud: true },
      { id: "9a8b7c6d00004000", label: "side", cloud: true },
    ]);
    const heard: unknown[] = [];
    api.hubs.subscribe((list) => heard.push(list));
    expect(await api.hubs.update(ACME, { label: "  Acme  Inc ", color: "green" })).toEqual({ ok: true });
    expect((await api.hubs.list())[0]).toEqual({ id: ACME, label: "Acme Inc", cloud: true, color: "green" });
    expect(heard).toHaveLength(1);
    expect(JSON.parse(stored.get("fleetd.web.teams") ?? "{}")).toEqual({ [SESSION.teams[0]?.id ?? ""]: { label: "Acme Inc", color: "green" } });
  });

  it("renames the team itself for an owner or admin, the address the same; anyone else's name stays in this browser", async () => {
    const team = SESSION.teams[0]?.id ?? "";
    const { api, stored, calls } = setup((path, init) =>
      path === `/t/${team}/accounts/v1/team` && init?.method === "POST"
        ? Response.json({ name: (JSON.parse(init.body as string) as { name: string }).name, address: "acme.fleetd.dev", canRename: true })
        : new Response(null, { status: 404 }),
    );
    expect(await api.hubs.update(ACME, { label: "Acme Inc", color: "green" })).toEqual({ ok: true });
    expect(calls.some((c) => c.path === `/t/${team}/accounts/v1/team`)).toBe(true);
    expect((await api.hubs.list())[0]).toEqual({ id: ACME, label: "Acme Inc", cloud: true, color: "green" });
    // The name is the team's now: this browser keeps only its colour.
    expect(JSON.parse(stored.get("fleetd.web.teams") ?? "{}")).toEqual({ [team]: { color: "green" } });
  });

  it("keeps a member's name in this browser, and an owner's rename the cloud refuses or can't take renames nothing and says so", async () => {
    const team = SESSION.teams[0]?.id ?? "";
    const refusing = (answer: () => Response) =>
      setup((path, init) => (path === `/t/${team}/accounts/v1/team` && init?.method === "POST" ? answer() : new Response(null, { status: 404 })));
    // A member: the cloud says only an owner or admin renames it, so it is this browser's name for the team.
    const member = setup(memberRename);
    expect(await member.api.hubs.update(ACME, { label: "Our Acme", color: null })).toEqual({ ok: true });
    expect((await member.api.hubs.list())[0]?.label).toBe("Our Acme");
    // The cloud down, or a refusal that isn't about who may: the old name stays, here and in storage.
    const down = refusing(() => Response.json({ code: "unavailable", message: "fleetd cloud couldn't finish this just now.", fix: "Try again in a minute." }, { status: 503 }));
    expect(await down.api.hubs.update(ACME, { label: "Acme Inc", color: null })).toEqual({
      ok: false,
      message: "The workspace wasn't renamed: fleetd cloud couldn't finish this just now. Try again in a minute.",
    });
    expect((await down.api.hubs.list())[0]?.label).toBe("acme");
    expect(down.stored.has("fleetd.web.teams")).toBe(false);
    const offline = setup((path, init) => {
      if (path === `/t/${team}/accounts/v1/team` && init?.method === "POST") throw new TypeError("Failed to fetch");
      return new Response(null, { status: 404 });
    });
    expect(await offline.api.hubs.update(ACME, { label: "Acme Inc", color: null })).toEqual({
      ok: false,
      message: "The workspace wasn't renamed: Can't reach fleetd cloud. Check your connection, then try again.",
    });
    expect((await offline.api.hubs.list())[0]?.label).toBe("acme");
  });

  it("knows a Skip for now pressed on another device before the app starts, and sends this one's to the team", async () => {
    const team = SESSION.teams[0]?.id ?? "";
    const stored = new Map<string, string>();
    const { api, calls } = setup(undefined, { ...SESSION, teams: SESSION.teams.map((t, i) => (i === 0 ? { ...t, later: true as const } : t)) }, stored);
    expect(JSON.parse(stored.get(`fleetd.start.${ACME}`) ?? "{}")).toEqual({ later: true });
    expect(stored.has("fleetd.start.9a8b7c6d00004000")).toBe(false);
    await api.cloud.startLater?.(ACME);
    expect(calls.find((c) => c.path === `/t/${team}/accounts/v1/start`)?.init?.method).toBe("POST");
  });

  it("keeps two teams whose ids begin alike as two hubs, each with its own socket", () => {
    const twins: WebSession = {
      ...SESSION,
      teams: [
        { id: "acme-corporation-eu", name: "acme-eu", url: "https://acme-eu.fleetd.dev" },
        { id: "acme-corporation-us", name: "acme-us", url: "https://acme-us.fleetd.dev" },
      ],
    };
    const { api, sockets } = setup(undefined, twins);
    const listed = api.hubs.initial;
    expect(listed.map((h) => h.label)).toEqual(["acme-eu", "acme-us"]);
    expect(new Set(listed.map((h) => h.id)).size).toBe(2);
    for (const h of listed) api.hub.subscribe(h.id, () => undefined);
    expect(sockets.map((s) => s.url)).toEqual(["wss://app.fleetd.dev/t/acme-corporation-eu/app", "wss://app.fleetd.dev/t/acme-corporation-us/app"]);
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

  it("starts the page again on the gate, saying whose session ended, when a refused socket finds the session gone", async () => {
    const { api, sockets, went, stored } = setup((path) => (path === "/web/session" ? new Response(null, { status: 401 }) : new Response(null, { status: 404 })));
    api.hub.subscribe(ACME, () => undefined);
    sockets[0]?.events.onClose(4401, "unauthorized");
    await vi.runAllTimersAsync();
    expect(went).toEqual(["reload"]);
    expect(stored.get("fleetd.web.ended")).toBe(SESSION.email);
    // Signed in again, the app starts with nothing left to say.
    setup(undefined, SESSION, stored);
    expect(stored.has("fleetd.web.ended")).toBe(false);
  });

  it("goes to the welcome page that says the account is deleted, though the cloud ends the session before it answers", async () => {
    let answer: (r: Response) => void = () => undefined;
    const { api, calls, sockets, went, stored } = setup((path) => {
      if (path.endsWith("/account/delete")) return new Promise<Response>((resolve) => (answer = resolve));
      return path === "/web/session" ? new Response(null, { status: 401 }) : new Response(null, { status: 404 });
    });
    api.hub.subscribe(ACME, () => undefined);
    const deleting = api.cloud.deleteAccount(SESSION.email);
    await vi.waitFor(() => expect(calls.some((c) => c.path.endsWith("/account/delete"))).toBe(true));
    // fleetd cloud closes the workspace's sockets and ends the session first, then answers the delete.
    sockets[0]?.events.onClose(4401, "This workspace was deleted.");
    await vi.runAllTimersAsync();
    answer(json({ deleted: SESSION.email, workspaces: ["acme"] }));
    expect(await deleting).toEqual({ ok: true, workspaces: ["acme"] });
    await vi.runAllTimersAsync();
    expect(went).toEqual(["/?deleted=1"]);
    expect(stored.has("fleetd.web.ended")).toBe(false);
  });

  it("goes to Sign in, not to a session that ended, though Sign out's sockets close before it answers", async () => {
    let answer: (r: Response) => void = () => undefined;
    const { api, calls, sockets, went, stored } = setup((path) => {
      if (path === "/web/sign-out") return new Promise<Response>((resolve) => (answer = resolve));
      return path === "/web/session" ? new Response(null, { status: 401 }) : new Response(null, { status: 404 });
    });
    api.hub.subscribe(ACME, () => undefined);
    const signingOut = api.cloud.signOut();
    await vi.waitFor(() => expect(calls.some((c) => c.path === "/web/sign-out")).toBe(true));
    // fleetd cloud ends the session and closes the sockets, then answers.
    sockets[0]?.events.onClose(4401, "unauthorized");
    await vi.runAllTimersAsync();
    answer(new Response(null, { status: 204 }));
    expect(await signingOut).toEqual({ kept: [] });
    await vi.runAllTimersAsync();
    expect(went).toEqual(["/"]);
    expect(stored.has("fleetd.web.ended")).toBe(false);
  });

  it("starts the page again when the session's teams changed since", async () => {
    const { api, sockets, went } = setup(() => json({ email: SESSION.email, teams: SESSION.teams.slice(1) }));
    api.hub.subscribe(ACME, () => undefined);
    sockets[0]?.events.onClose(4401, "unauthorized");
    await vi.runAllTimersAsync();
    expect(went).toEqual(["reload"]);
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

  it("has the team frame a report by reference, uploading nothing, and uploads it to a cloud that can't", async () => {
    const team = SESSION.teams[0]?.id ?? "";
    const source = { projectRef: { machineId: "devbox", projectId: "p1" }, name: "sweep-report", version: 3 };
    const byRef = setup((path) => (path === `/t/${team}/web/frames/ref` ? json({ url: "https://acme.fleetd.dev/frames/ref" }) : new Response(null, { status: 404 })));
    expect(await byRef.api.artifactFrame("<p>big</p>", ACME, source)).toEqual({ url: "https://acme.fleetd.dev/frames/ref", key: "ab".repeat(16) });
    expect(byRef.calls).toHaveLength(1);
    expect(JSON.parse(byRef.calls[0]?.init?.body as string)).toEqual({ ...source, key: "ab".repeat(16) });
    expect(header(byRef.calls[0]?.init, "content-type")).toBe("application/json");
    // An older cloud has no such path: the page goes up as before.
    const older = setup((path) => (path === `/t/${team}/web/frames` ? json({ url: "https://acme.fleetd.dev/frames/abc" }) : new Response(null, { status: 404 })));
    expect(await older.api.artifactFrame("<p>big</p>", ACME, source)).toEqual({ url: "https://acme.fleetd.dev/frames/abc", key: "ab".repeat(16) });
    expect(older.calls.map((c) => c.path)).toEqual([`/t/${team}/web/frames/ref`, `/t/${team}/web/frames`]);
    // Signed out is signed out, with nothing uploaded.
    const out = setup(() => new Response(null, { status: 401 }));
    await expect(out.api.artifactFrame("<p>big</p>", ACME, source)).rejects.toThrow(/Signed out/u);
    expect(out.calls).toHaveLength(1);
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

  it("answers the desktop-only parts as needing the desktop app", async () => {
    const { api } = setup();
    expect(await api.github.connect(ACME)).toMatchObject({ ok: false, error: { code: "desktop_only" } });
    expect(await api.hub.connect("http://devbox:4790", "k")).toEqual({ ok: false, message: NEEDS_DESKTOP });
    await expect(api.macSetup.status()).rejects.toThrow(NEEDS_DESKTOP);
    expect(await api.updates.state()).toEqual({ current: "test", app: { kind: "unsupported" }, release: null });
    expect(await api.projects.pickFolder()).toBeNull();
    expect(await api.machines.thisComputer()).toEqual({ kind: "none" });
    expect(await api.files.show("/tmp/x")).toEqual({ ok: false, message: NEEDS_DESKTOP });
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

  it("deletes a team for its owner on this origin with the cookie, then goes to the start; a refusal stays, in the team's words", async () => {
    const team = SESSION.teams[0]?.id ?? "";
    const refused = setup(() => json({ code: "running", message: "An agent is running in this workspace.", fix: "Stop them, then delete the workspace." }, 409));
    expect(await refused.api.cloud.deleteTeam(ACME, "acme")).toEqual({
      ok: false,
      failure: { code: "running", message: "An agent is running in this workspace.", fix: "Stop them, then delete the workspace." },
    });
    expect(refused.went).toEqual([]);
    const { api, calls, went } = setup(() => json({ deleted: "acme" }));
    expect(await api.cloud.deleteTeam(ACME, " acme ")).toEqual({ ok: true });
    expect(calls[0]).toMatchObject({ path: `/t/${team}/accounts/v1/team/delete`, init: { method: "POST", body: JSON.stringify({ name: "acme" }) } });
    expect(header(calls[0]?.init, "authorization")).toBeNull();
    expect(went).toEqual(["/"]);
  });

  it("makes a new workspace on this origin with the cookie, keeps the session that lists it, and opens on its Get started", async () => {
    const team = SESSION.teams[0]?.id ?? "";
    const made = { id: "c1d2e3f4-0000-4000-8000-000000000003", name: "side-project", url: "https://side-project.fleetd.dev" };
    const refused = setup(() => json({ code: "workspace_cap", message: "You've made 10 workspaces, the most one person can have.", fix: "Delete one you don't use in Settings › Workspace, then make a new one." }, 403));
    expect(await refused.api.cloud.newWorkspace(ACME, "Side project")).toEqual({
      ok: false,
      failure: { code: "workspace_cap", message: "You've made 10 workspaces, the most one person can have.", fix: "Delete one you don't use in Settings › Workspace, then make a new one." },
    });
    expect(refused.went).toEqual([]);
    const { api, calls, went, stored } = setup((path) => (path === "/web/session" ? json({ email: SESSION.email, teams: [...SESSION.teams, made] }) : json({ team: { ...made, made: true } })));
    expect(await api.cloud.newWorkspace(ACME, " Side project ")).toEqual({ ok: true, hub: "c1d2e3f400004000" });
    expect(calls[0]).toMatchObject({ path: `/t/${team}/accounts/v1/workspaces`, init: { method: "POST", body: JSON.stringify({ name: "Side project" }) } });
    expect(header(calls[0]?.init, "authorization")).toBeNull();
    expect(header(calls[0]?.init, "x-fleetd-web")).toBe("1");
    expect(went).toEqual([`/?team=${made.id}#/start?at=c1d2e3f400004000`]);
    // The next page opens at once on the account as it is now, the new workspace among its own.
    expect(JSON.stringify([...stored.values()])).toContain(made.id);
    // No name typed: none sent, the cloud names it.
    const unnamed = setup(() => json({ team: { ...made, made: true } }));
    await unnamed.api.cloud.newWorkspace(ACME, "  ");
    expect(unnamed.calls[0]?.init?.body).toBe("{}");
  });

  it("says a sign-out that didn't reach the cloud failed, and stays", async () => {
    const t = setup(() => json({ code: "failed", message: "Something broke." }, 503));
    expect(await t.api.cloud.signOut()).toEqual({ kept: [], failure: { code: "failed", message: "Not signed out: Something broke." } });
    expect(t.went).toEqual([]);
    const gone = setup(() => new Response(null, { status: 401 }));
    expect(await gone.api.cloud.signOut()).toEqual({ kept: [] });
    expect(gone.went).toEqual(["/"]);
  });

  it("signs out at the cloud, then goes to the start", async () => {
    const { api, calls, went } = setup(() => new Response(null, { status: 204 }));
    await api.cloud.signOut();
    expect(calls[0]).toMatchObject({ path: "/web/sign-out", init: { method: "POST" } });
    expect(went).toEqual(["/"]);
  });

  it("opens http(s) links in a new tab, and says when the browser blocked it", async () => {
    const t = setup();
    expect(await t.api.openExternal("javascript:alert(1)")).toMatchObject({ ok: false });
    expect(await t.api.openExternal("https://github.com/acme/app/pull/1")).toEqual({ ok: true });
    t.block();
    const blocked = await t.api.openExternal("https://fleetd.sh");
    expect(blocked.ok ? "" : blocked.message).toMatch(/blocked/u);
    expect(t.opened).toEqual(["https://github.com/acme/app/pull/1", "https://fleetd.sh/"]);
  });

  it("opens a session's pop-out as a tab of this page at its route", async () => {
    const t = setup();
    await t.api.app.sessionWindow({ machineId: "devbox", projectId: "p1", session: "s1", hub: ACME });
    expect(t.opened).toEqual([`/#/session/devbox/p1/s1?at=${ACME}`]);
  });

  it("sends a caught error to the workspace the screen names, scrubbed, once", async () => {
    const t = setup();
    const side = teamHubId(SESSION.teams[1]?.id ?? "");
    t.api.hub.subscribe(side, () => undefined);
    const socket = t.sockets[0];
    if (socket === undefined) throw new Error("no socket");
    socket.events.onOpen();
    socket.events.onText(JSON.stringify({ t: "ready", protocol: 1 }));
    const error = { what: "the conversation", name: "TypeError", message: "x is undefined in \"a message the person typed, word for word\"", stack: "TypeError: x\n    at Chat (https://app.fleetd.dev/assets/main-a1.js:1:2)", route: `#/project/devbox/p1?at=${side}` };
    await t.api.app.logError(error);
    await t.api.app.logError(error);
    await vi.advanceTimersByTimeAsync(0);
    const sent = socket.sent.filter((f) => f["t"] === "call" && f["tool"] === "app_error_report");
    expect(sent).toHaveLength(1);
    const report = (sent[0]?.["input"] as { errors: Array<Record<string, unknown>> }).errors[0];
    expect(report).toMatchObject({ platform: "web", fatal: false, screen: "#/project/…", message: 'the conversation: TypeError: x is undefined in "…"' });
    expect(report?.["stack"]).toBe("at Chat (https://app.fleetd.dev/assets/main-a1.js:1:2)");
  });

  it("saves a chat's file as a download, never opened in a tab of this origin", async () => {
    const t = setup();
    t.api.hub.subscribe(ACME, () => undefined);
    const socket = t.sockets[0];
    if (socket === undefined) throw new Error("no socket");
    socket.events.onOpen();
    socket.events.onText(JSON.stringify({ t: "ready", protocol: 1 }));
    socket.events.onText(JSON.stringify({ t: "snapshot", cursor: 1, machines: [] }));
    const opened = t.api.files.open(ACME, { projectRef: { machineId: "devbox", projectId: "p1" }, attachmentId: "F1" });
    await vi.advanceTimersByTimeAsync(0);
    const asked = socket.sent.find((f) => f["t"] === "call" && f["tool"] === "attachment_get");
    socket.events.onText(JSON.stringify({ t: "result", id: asked?.["id"], output: { name: "report.pdf", mime: "application/pdf", bytes: 7, dataB64: "PHA+PC9wPg==" } }));
    expect(await opened).toEqual({ ok: true });
    expect(t.saved.map((s) => [s.name, s.blob.type])).toEqual([["report.pdf", "application/octet-stream"]]);
  });
});

describe("socketUrl and platformOf", () => {
  it("makes a team's socket address of this origin's", () => {
    expect(socketUrl("https://app.fleetd.dev", "t 1")).toBe("wss://app.fleetd.dev/t/t%201/app");
    expect(socketUrl("http://127.0.0.1:4800", "t1")).toBe("ws://127.0.0.1:4800/t/t1/app");
  });

  it("reads the computer from the browser, for ⌘ on a Mac", () => {
    expect(platformOf("MacIntel")).toBe("darwin");
    expect(platformOf("macOS")).toBe("darwin");
    expect(platformOf("Win32")).toBe("win32");
    expect(platformOf("Linux x86_64")).toBe("linux");
    expect(platformOf("")).toBe("other");
  });
});

describe("followBrowser", () => {
  const page = () => {
    const on = new Map<string, Array<(e: { persisted?: boolean }) => void>>();
    let tick: () => void = () => undefined;
    let clock = 1_000_000;
    const doc = { visibilityState: "visible" as DocumentVisibilityState, addEventListener: (k: string, f: () => void) => void on.set(k, [...(on.get(k) ?? []), f]) };
    const target = {
      document: doc,
      addEventListener: (k: string, f: (e: { persisted?: boolean }) => void) => void on.set(k, [...(on.get(k) ?? []), f]),
      setInterval: (f: () => void) => ((tick = f), 1),
    };
    const hub = { probe: vi.fn(), check: vi.fn(), woke: vi.fn(), shown: vi.fn() };
    followBrowser([hub as unknown as WebHub], target as unknown as Parameters<typeof followBrowser>[1], () => clock);
    const fire = (k: string, e: { persisted?: boolean } = {}) => {
      for (const f of on.get(k) ?? []) f(e);
    };
    const pass = (ms: number) => {
      clock += ms;
      tick();
    };
    return { hub, doc, fire, pass };
  };

  it("checks the link when the window is focused, and probes it when the network is back", () => {
    const { hub, fire } = page();
    fire("focus");
    expect(hub.check).toHaveBeenCalledTimes(1);
    fire("online");
    expect(hub.probe).toHaveBeenCalledTimes(1);
  });

  it("takes a clock that jumped while the page showed as a sleep, and dials again", () => {
    const { hub, doc, pass } = page();
    pass(SLEEP_TICK_MS);
    expect(hub.woke).not.toHaveBeenCalled();
    pass(SLEEP_GAP_MS + 1);
    expect(hub.woke).toHaveBeenCalledTimes(1);
    // A hidden tab's timers are slowed: its gaps aren't sleeps.
    doc.visibilityState = "hidden";
    pass(SLEEP_TICK_MS);
    pass(60_000);
    expect(hub.woke).toHaveBeenCalledTimes(1);
  });
});

describe("followFreshBuild", () => {
  const page = (href: string) => {
    const kept = new Map<string, string>();
    let failed: ((e: Event) => void) | undefined;
    const went: string[] = [];
    const shown: string[] = [];
    const target = {
      location: { href, replace: (u: string) => void went.push(u) } as unknown as Location,
      history: { state: null, replaceState: (_s: unknown, _t: string, u: string) => void shown.push(u) } as unknown as History,
      sessionStorage: { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) },
      addEventListener: (_t: "vite:preloadError", l: (e: Event) => void) => void (failed = l),
    };
    followFreshBuild(target);
    const fail = () => {
      const e = new Event("vite:preloadError", { cancelable: true });
      failed?.(e);
      return e.defaultPrevented;
    };
    return { kept, went, shown, fail, target };
  };

  it("loads the page once more, fresh, when a chunk of an older build fails to load", () => {
    const p = page("https://app.fleetd.dev/?team=t1#/project/a/b");
    expect(p.fail()).toBe(true);
    expect(p.went).toEqual(["https://app.fleetd.dev/?team=t1&fresh=1#/project/a/b"]);
  });

  it("takes `fresh` off the address, and doesn't reload again in that load: a second failure shows its error card", () => {
    const first = page("https://app.fleetd.dev/#/x");
    first.fail();
    const again = page("https://app.fleetd.dev/?fresh=1#/x");
    // The same tab's storage: the flag the first load set is still there.
    for (const [k, v] of first.kept) again.kept.set(k, v);
    expect(again.shown).toEqual(["/#/x"]);
    expect(again.fail()).toBe(false);
    expect(again.went).toEqual([]);
  });
});
