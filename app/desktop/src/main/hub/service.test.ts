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

  it("tells one key from another in every state, the same at each start, without saying the key", () => {
    const start = (key: string) => {
      const service = new HubService({ kind: "hub", id: "hub", credentials: {} as CredentialEnv, loaded: { saved: { url: "http://devbox:4790", key } }, ephemeral: true, transport: noSocket, cache: cacheFile().cache });
      service.start();
      const state = service.state();
      service.stop();
      return state.phase === "unpaired" ? undefined : state.key;
    };
    const [first, again, other] = [start("k1"), start("k1"), start("k2")];
    expect(first).toMatch(/^[0-9a-f]{16}$/);
    expect(again).toBe(first);
    expect(other).not.toBe(first);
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
});
