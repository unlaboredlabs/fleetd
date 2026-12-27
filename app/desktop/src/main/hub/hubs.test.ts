import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import type { WebContents } from "electron";
import { afterEach, describe, expect, it } from "vitest";
import type { HubFrame } from "../../shared/hub";
import { loadCredentials, saveCredentials, type CredentialEnv } from "./credentials";
import type { FixtureFile } from "./fixture";
import { HUB_LIST, HUB_LIST_BAD, Hubs, RECOVERED_NOTE, revokeOwnKey } from "./hubs";
import type { Transport } from "./transport";

const dirs: string[] = [];
const dir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "fleetd-hubs-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const noSocket: Transport = () => ({ send: () => undefined, ping: () => undefined, close: () => undefined });

const setup = () => {
  const home = dir();
  const credentials: CredentialEnv = { dir: home, platform: "linux", crypto: null, keychain: null, teamSigned: () => false, bundleId: () => null };
  const make = () => new Hubs({ kind: "hub", dir: home, credentials, vars: {}, transport: noSocket, cacheDir: dir() });
  return { home, credentials, make };
};

describe("hubs", () => {
  it("marks a team from signing in to fleetd cloud as the account's, on a fresh app and beside a hub of one's own, across launches", () => {
    const fresh = setup().make();
    expect(fresh.connectCloud({ url: "https://acme.fleetd.dev", key: "k1" }, "acme")).toEqual({ ok: true });
    expect(fresh.list()).toEqual([{ id: "hub", label: "acme", cloud: true }]);
    fresh.stop();

    const other = setup();
    saveCredentials(other.credentials, { url: "http://devbox:4790", key: "k0" });
    const hubs = other.make();
    expect(hubs.connectCloud({ url: "https://acme.fleetd.dev", key: "k1" }, "acme")).toEqual({ ok: true });
    // Signing in again pairs the same team again rather than listing it twice.
    expect(hubs.connectCloud({ url: "https://acme.fleetd.dev/", key: "k2" }, "acme")).toEqual({ ok: true });
    expect(hubs.list().map((h) => [h.label, h.cloud])).toEqual([["devbox", undefined], ["acme", true]]);
    expect(hubs.cloudHubs().map((h) => h.label)).toEqual(["acme"]);
    const id = hubs.list()[1]?.id ?? "";
    expect(hubs.update(id, { label: "Acme", color: null })).toEqual({ ok: true });
    hubs.stop();
    const again = other.make();
    expect(again.list()[1]).toEqual({ id, label: "Acme", cloud: true });
    again.stop();
  });

  it("starts an upgraded app as its first hub, labelled by host until named, and writes nothing until a change", () => {
    const { home, credentials, make } = setup();
    saveCredentials(credentials, { url: "http://devbox.tail1234.ts.net:4790", key: "k1" });
    const hubs = make();
    expect(hubs.list()).toEqual([{ id: "hub", label: "devbox" }]);
    expect(existsSync(join(home, HUB_LIST))).toBe(false);
    hubs.stop();
  });

  it.each(["http://127.0.0.1:4790", "http://localhost:4790", "http://100.64.0.1:4790", "http://[::1]:4790"])("lists a workspace paired at %s without a name as it calls itself, across launches", (url) => {
    const { make } = setup();
    const hubs = make();
    const seen: string[][] = [];
    hubs.onChange((list) => seen.push(list.map((h) => h.label)));
    expect(hubs.connect({ url, key: "k1" }, undefined, "devbox")).toEqual({ ok: true });
    expect(seen).toEqual([["devbox"]]);
    hubs.stop();
    const again = make();
    expect(again.list()).toEqual([{ id: "hub", label: "devbox" }]);
    again.stop();
  });

  it("keeps a given name, a host name in the address and the name of a workspace already paired over what the workspace calls itself", () => {
    const labels = (connect: (hubs: Hubs) => void, saved?: string): string[] => {
      const { credentials, make } = setup();
      if (saved !== undefined) saveCredentials(credentials, { url: saved, key: "k0" });
      const hubs = make();
      connect(hubs);
      hubs.stop();
      return hubs.list().map((h) => h.label);
    };
    const local = { url: "http://127.0.0.1:4790", key: "k1" };
    expect(labels((hubs) => hubs.connect(local, { label: "Personal" }, "devbox"))).toEqual(["Personal"]);
    expect(labels((hubs) => hubs.connect({ ...local, url: "http://studio.tail1234.ts.net:4790" }, undefined, "devbox"))).toEqual(["studio"]);
    expect(labels((hubs) => hubs.connect(local, undefined, "devbox"), local.url)).toEqual(["127.0.0.1"]);
    // Named before it was paired.
    expect(labels((hubs) => (hubs.update("hub", { label: "Mine", color: null }), hubs.connect(local, { hub: "hub" }, "devbox")))).toEqual(["Mine"]);
    // Nothing to call it by.
    expect(labels((hubs) => hubs.connect(local))).toEqual(["127.0.0.1"]);
  });

  it("removes one hub and its key, leaving the other; the last one forgets its key and starts over under a new id", () => {
    const { home, credentials, make } = setup();
    saveCredentials(credentials, { url: "http://devbox:4790", key: "k1" });
    const hubs = make();
    hubs.connect({ url: "http://acme-hub:4790", key: "k2" }, { label: "Acme" });
    const acme = hubs.list()[1]?.id ?? "";
    const seen: string[][] = [];
    hubs.onChange((list) => seen.push(list.map((h) => h.label)));
    hubs.remove("hub");
    expect(hubs.list()).toEqual([{ id: acme, label: "Acme" }]);
    expect(existsSync(join(home, "desktop-hub.json"))).toBe(false);
    expect(seen).toEqual([["Acme"]]);
    hubs.remove(acme);
    const [left] = hubs.list();
    expect(left?.label).toBe("Workspace");
    expect([acme, "hub"]).not.toContain(left?.id);
    expect(hubs.get(left?.id ?? "")?.state().phase).toBe("unpaired");
    expect(hubs.firstRun()).toBe(true);
    hubs.stop();
  });

  it("detaches a hub: gone from the list and its key gone at once, its link open until it's ended (a sign-out's last revoke)", () => {
    const { credentials, home, make } = setup();
    let dialed = 0;
    let closed = 0;
    const counting: Transport = () => {
      dialed++;
      const close = () => {
        closed++;
      };
      return { send: () => undefined, ping: () => undefined, close };
    };
    const hubs = new Hubs({ kind: "hub", dir: home, credentials, vars: {}, transport: counting, cacheDir: dir() });
    hubs.start();
    expect(hubs.connectCloud({ url: "https://acme.fleetd.dev", key: "k1" }, "acme")).toEqual({ ok: true });
    expect(dialed).toBe(1);
    const end = hubs.detach("hub");
    const [left] = hubs.list();
    expect(left?.id).not.toBe("hub");
    expect(hubs.cloudHubs()).toEqual([]);
    expect(loadCredentials(credentials, "hub").saved).toBeNull();
    // A fresh launch finds nothing of it.
    expect(make().list().map((h) => h.cloud)).toEqual([undefined]);
    expect(closed).toBe(0);
    end();
    expect(closed).toBe(1);
    hubs.stop();
  });

  it("loses no hub to a list it can't read: keeps it aside, finds the hubs again from their keys, and says so", () => {
    const { home, credentials, make } = setup();
    saveCredentials(credentials, { url: "http://devbox:4790", key: "k1" });
    const first = make();
    first.connect({ url: "http://acme-hub:4790", key: "k2" }, { label: "Acme" });
    const acme = first.list()[1]?.id ?? "";
    first.stop();
    writeFileSync(join(home, HUB_LIST), "{ not json");
    const hubs = make();
    expect(hubs.list()).toEqual([
      { id: "hub", label: "devbox", note: RECOVERED_NOTE },
      { id: acme, label: "acme-hub", note: RECOVERED_NOTE },
    ]);
    expect(hubs.get(acme)?.state()).toMatchObject({ hub: "http://acme-hub:4790" });
    expect(readFileSync(join(home, HUB_LIST_BAD), "utf8")).toBe("{ not json");
    // The hubs found again are saved, so the next launch has them without the note.
    hubs.stop();
    const again = make();
    expect(again.list().map((h) => [h.id, h.note])).toEqual([
      ["hub", undefined],
      [acme, undefined],
    ]);
    again.stop();
  });

  it("tags each hub's frames with its id, so one window hears both", () => {
    const one = (name: string, phase: "live" | "retrying"): FixtureFile => ({
      version: 1,
      name,
      note: "",
      now: "2026-10-19T10:30:00.000Z",
      state: phase === "live" ? { phase, hub: `http://${name}:4790`, protocol: 1 } : { phase, hub: `http://${name}:4790`, reason: "refused", retryAt: 0 },
      frames: [],
      calls: [],
    });
    const hubs = new Hubs({ kind: "fixture", fixture: { ...one("devbox", "live"), label: "Personal", hubs: [{ label: "Acme", color: "amber", fixture: one("acme", "retrying") }] } });
    expect(hubs.list()).toEqual([
      { id: "hub", label: "Personal" },
      { id: "h2", label: "Acme", color: "amber" },
    ]);
    const sent: Array<[string, HubFrame]> = [];
    const contents = Object.assign(new EventEmitter(), { isDestroyed: () => false, send: (_channel: string, hub: string, frame: HubFrame) => sent.push([hub, frame]) });
    for (const service of hubs.all()) service.subscribe(contents as unknown as WebContents);
    // Each starts from its own state: one live, the other offline beside it.
    expect(sent.map(([hub, f]) => [hub, f.t === "state" ? f.state.phase : f.t])).toEqual([
      ["hub", "live"],
      ["h2", "retrying"],
    ]);
    hubs.stop();
    // A later hub may be a fleetd cloud team, as a moved workspace's is beside it.
    const moved = new Hubs({ kind: "fixture", fixture: { ...one("devbox", "live"), label: "devbox", hubs: [{ label: "Sam's workspace", cloud: true, fixture: one("sams", "live") }] } });
    expect(moved.list()).toEqual([
      { id: "hub", label: "devbox" },
      { id: "h2", label: "Sam's workspace", cloud: true },
    ]);
    moved.stop();
  });
});

// Mac S2: Remove forgot the key here, and the workspace kept accepting it.
describe("revokeOwnKey", () => {
  it("signs this device's own key out: people_list names it, device_revoke revokes it", async () => {
    const calls: Array<{ tool: string; input: unknown }> = [];
    const service = {
      call: (r: { tool: string; input: unknown }) => {
        calls.push({ tool: r.tool, input: r.input });
        return Promise.resolve({ ok: true as const, output: r.tool === "people_list" ? { people: [], devices: [], invites: [], thisDevice: "key_abc" } : {} });
      },
    };
    expect(await revokeOwnKey(service as never)).toBe(true);
    expect(calls).toEqual([
      { tool: "people_list", input: {} },
      { tool: "device_revoke", input: { keyId: "key_abc" } },
    ]);
  });
});
