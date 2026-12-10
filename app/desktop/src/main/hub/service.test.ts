import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cacheHub, HubCacheFile } from "./cache";
import { HubService } from "./service";
import type { CredentialEnv } from "./credentials";
import type { Transport } from "./transport";

const dirs: string[] = [];
const cacheFile = (): { file: string; cache: HubCacheFile } => {
  const dir = mkdtempSync(join(tmpdir(), "fleetd-cache-"));
  dirs.push(dir);
  const file = join(dir, "hub-cache.json");
  return { file, cache: new HubCacheFile(file) };
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const noSocket: Transport = () => ({ send: () => undefined, ping: () => undefined, close: () => undefined });
const cacheText = (hub: string) => JSON.stringify({ version: 1, hub, asOf: "2026-10-19T09:02:00.000Z", projects: [], chatStates: [], chats: [], sends: {} });

describe("hub service", () => {
  it("keeps the offline cache for the paired hub only, and Forget deletes it", () => {
    const { file, cache } = cacheFile();
    const vars = { FLEETD_HUB_URL: "http://devbox:4790", FLEETD_AGENT_KEY: "k1" };
    const service = new HubService({ kind: "hub", id: "hub", credentials: {} as CredentialEnv, loaded: { saved: { url: vars.FLEETD_HUB_URL, key: vars.FLEETD_AGENT_KEY } }, ephemeral: true, transport: noSocket, cache });
    // Another hub's cache is neither kept nor handed back.
    service.cacheWrite(cacheText("http://other:4790"));
    expect(service.cacheRead()).toBeNull();
    service.cacheWrite("not json");
    expect(service.cacheRead()).toBeNull();
    service.cacheWrite(cacheText("http://devbox:4790"));
    expect(service.cacheRead()).toBe(cacheText("http://devbox:4790"));
    service.forget();
    expect(existsSync(file)).toBe(false);
    expect(service.cacheRead()).toBeNull();
    service.stop();
  });

  it("reads the hub envelope via the fast path and keeps async writes serialized behind clear", async () => {
    const { cache } = cacheFile();
    expect(cacheHub(cacheText("http://devbox:4790"))).toBe("http://devbox:4790");
    expect(cacheHub(JSON.stringify({ hub: "http://devbox:4790", version: 1 }))).toBe("http://devbox:4790");
    expect(cacheHub('{"version":1,"hub":"http://devbox:4790"')).toBeUndefined();
    expect(cacheHub(JSON.stringify({ version: 99, hub: "http://devbox:4790" }))).toBeUndefined();

    await cache.writeAsync(cacheText("http://devbox:4790"), "http://devbox:4790");
    expect(await cache.readAsync("http://devbox:4790")).toBe(cacheText("http://devbox:4790"));
    expect(await cache.readAsync("http://other:4790")).toBeNull();

    // A clear() while an async write is queued must not allow the queued write to resurrect the deleted file.
    const pending = cache.writeAsync(cacheText("http://devbox:4790"), "http://devbox:4790");
    cache.clear();
    await pending;
    expect(await cache.readAsync("http://devbox:4790")).toBeNull();
  });

  it("says each time its link becomes live, a reconnect too, and not again while it stays live", () => {
    const live = { phase: "live" as const, hub: "http://devbox:4790", protocol: 1 };
    const fixture = {
      version: 1 as const,
      name: "links",
      note: "",
      now: "2026-12-10T12:00:00.000Z",
      state: live,
      frames: [
        { t: "state" as const, state: live },
        { t: "state" as const, state: live },
        { t: "state" as const, state: { phase: "retrying" as const, hub: "http://devbox:4790", reason: "gone", retryAt: 0 } },
        { t: "state" as const, state: live },
      ],
      calls: [],
    };
    const service = new HubService({ kind: "fixture", id: "hub", fixture });
    let links = 0;
    service.onLive(() => links++);
    service.resync();
    expect(links).toBe(2);
    service.stop();
  });
});
