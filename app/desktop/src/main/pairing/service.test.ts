import { describe, expect, it } from "vitest";
import type { ConnectOutcome } from "../../shared/hub";
import type { FileRead } from "./appPairFile";
import type { Fetch } from "./hubHttp";
import { PairingService, type PairingDeps } from "./service";

const FILE = "/tmp/fleetd-test/app-pair.json";
const NOW = Date.parse("2026-10-19T08:00:00Z");

interface Seen {
  requests: Array<{ url: string; init: RequestInit }>;
  connected: Array<[url: string, key: string, hubName: string]>;
  removed: Array<string>;
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const appPair = (hub: string, expiresAt = "2026-10-19T08:10:00Z") => JSON.stringify({ hub, code: "abcd2345", expiresAt });

const setup = (
  answer: (url: string) => Response | Error,
  opts: { file?: FileRead; connect?: ConnectOutcome; firstRun?: boolean; listed?: ReturnType<PairingDeps["listed"]> } = {},
): { service: PairingService; seen: Seen } => {
  const seen: Seen = { requests: [], connected: [], removed: [] };
  const fetch: Fetch = (url, init) => {
    seen.requests.push({ url, init });
    const result = answer(url);
    return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
  };
  const deps: PairingDeps = {
    fetch,
    connect: (url, key, _target, hubName) => {
      seen.connected.push([url, key, hubName]);
      return opts.connect ?? { ok: true };
    },
    listed: () => opts.listed ?? null,
    firstRun: () => opts.firstRun ?? true,
    appPairFile: FILE,
    readFile: () => Promise.resolve(opts.file ?? { ok: false, missing: true }),
    remove: (path) => {
      seen.removed.push(path);
      return Promise.resolve();
    },
    now: () => NOW,
    deviceName: () => "devbox",
    keyStore: { kind: "os", where: "the macOS Keychain" },
    openSetup: () => Promise.resolve({ ok: true, terminal: "Terminal" }),
  };
  return { service: new PairingService(deps), seen };
};

const paired = { key: "fld_test", hubUrl: "http://100.64.0.1:4790", hubName: "your console" };
const healthy = { ok: true, version: "0.5.0", protocol: 1 };
const byPath = (routes: Record<string, Response | Error>) => (url: string) => routes[new URL(url).pathname] ?? new TypeError("fetch failed");

describe("a typed code", () => {
  it("posts the normalized code without auth, then saves and connects with the new key", async () => {
    const { service, seen } = setup(() => json(200, paired));
    const outcome = await service.redeem({ hub: "100.64.0.1:4790", code: "abcd 2345" });
    expect(outcome).toEqual({ ok: true, hubName: "your console" });
    const [request] = seen.requests;
    expect(request?.url).toBe("http://100.64.0.1:4790/pair");
    expect(request?.init.method).toBe("POST");
    expect(JSON.stringify(request?.init.headers).toLowerCase()).not.toContain("authorization");
    expect(JSON.parse(request?.init.body as string)).toEqual({ code: "ABCD-2345", deviceName: "devbox" });
    expect(seen.connected).toEqual([["http://100.64.0.1:4790", "fld_test", "your console"]]);
  });
});

describe("an opened link", () => {
  const at = { hub: "http://100.64.0.1:4790", code: "ABCD-2345" };
  const said = { state: "open", person: "Max", role: "member", own: false, invitedBy: "Ada", workspace: "Lantern Workshop" };

  it("asks the workspace what it leads to, and burns nothing", async () => {
    const { service, seen } = setup(byPath({ "/pair/look": json(200, { kind: "invite", ...said }) }));
    expect(await service.look(at)).toEqual({ kind: "invite", invite: said });
    expect(seen.requests.map((r) => r.url)).toEqual(["http://100.64.0.1:4790/pair/look"]);
    expect(seen.connected).toEqual([]);
  });

  it("knows the workspace this app is already in, unless its key was refused", async () => {
    const answer = byPath({ "/pair/look": json(200, { kind: "invite", ...said }) });
    const listed = { id: "hub", label: "Lantern Workshop", refused: false };
    expect(await setup(answer, { listed }).service.look(at)).toMatchObject({ here: { id: "hub", label: "Lantern Workshop" } });
    expect(await setup(answer, { listed: { ...listed, refused: true } }).service.look(at)).not.toHaveProperty("here");
  });

  it("goes on to the form for a workspace too old to say, and says when the code is unknown or nothing answers", async () => {
    expect(await setup(byPath({ "/pair/look": json(404, {}) })).service.look(at)).toEqual({ kind: "code" });
    const unknown = { code: "pair_code_invalid", message: "This code isn't valid.", fix: "Ask for a new one." };
    expect(await setup(byPath({ "/pair/look": json(404, unknown) })).service.look(at)).toEqual({ kind: "failed", reached: true, failure: unknown });
    expect(await setup(() => new TypeError("fetch failed")).service.look(at)).toMatchObject({ kind: "failed", reached: false });
  });
});

describe("app-pair.json", () => {
  const file = { ok: true, text: appPair("http://100.64.0.1:4790") } as const;

  it("tells the page the hub, never the code", async () => {
    const { service } = setup(byPath({ "/healthz": json(200, healthy) }), { file });
    const start = await service.start();
    expect(start).toEqual({
      appPair: { hub: "http://100.64.0.1:4790", expired: false },
      problem: null,
      probe: { answers: true, hub: "http://100.64.0.1:4790", version: "0.5.0", protocol: 1 },
    });
    expect(JSON.stringify(start)).not.toMatch(/abcd|ABCD/u);
  });

  it("pairs from main against the file's own hub, then deletes the file", async () => {
    const { service, seen } = setup(byPath({ "/pair": json(200, paired) }), { file });
    expect(await service.auto()).toEqual({ ok: true, hubName: "your console" });
    expect(seen.requests.map((r) => r.url)).toEqual(["http://100.64.0.1:4790/pair"]);
    expect(seen.removed).toEqual([FILE]);
    expect(seen.connected).toEqual([["http://100.64.0.1:4790", "fld_test", "your console"]]);
  });

  it("only on first run", async () => {
    const { service, seen } = setup(byPath({ "/pair": json(200, paired) }), { file, firstRun: false });
    expect((await service.auto()).ok).toBe(false);
    expect(seen.requests).toEqual([]);
    expect(seen.removed).toEqual([]);
  });

  it("keeps the file when the hub only rate limited or couldn't be reached", async () => {
    const limited = setup(() => json(429, { code: "pair_rate_limited", message: "Too many tries.", fix: "Wait a minute, then try again." }), { file });
    await limited.service.auto();
    expect(limited.seen.removed).toEqual([]);
    const down = setup(() => new TypeError("fetch failed"), { file });
    await down.service.auto();
    expect(down.seen.removed).toEqual([]);
  });

  it("deletes an expired file on sight, and never sends its code", async () => {
    const stale = { ok: true, text: appPair("http://127.0.0.1:4790", "2026-10-19T07:00:00Z") } as const;
    const { service, seen } = setup(byPath({ "/pair": json(200, paired) }), { file: stale });
    expect((await service.start()).appPair).toEqual({ hub: "http://127.0.0.1:4790", expired: true });
    expect(seen.removed).toEqual([FILE]);
    expect((await service.auto()).ok).toBe(false);
    expect(seen.requests.some((r) => r.url.endsWith("/pair"))).toBe(false);
  });
});
