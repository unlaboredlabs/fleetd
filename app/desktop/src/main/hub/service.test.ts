import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubCacheFile } from "./cache";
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
});
