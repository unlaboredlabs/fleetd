// The release's own guard (metricsDevice.ts): a build made without the flag keeps and sends nothing on a cloud
// workspace, whatever its switch says; one made with it follows the switch, which the phone keeps.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HubState } from "./desktop";

const disk = vi.hoisted(() => new Set<string>());
vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));
vi.mock("expo-application", () => ({ nativeApplicationVersion: "0.9.47", nativeBuildVersion: "131" }));
vi.mock("expo-updates", () => ({ isEmbeddedLaunch: true, manifest: {} }));
vi.mock("expo-file-system", () => ({
  Paths: { document: "documents" },
  File: class {
    readonly #name: string;
    constructor(_: string, name: string) { this.#name = name; }
    get exists() { return disk.has(this.#name); }
    writeSync() { disk.add(this.#name); }
    delete() { disk.delete(this.#name); }
  },
}));

const STATE: HubState = {
  phase: "live", hub: "https://devbox.example", protocol: 1,
  analytics: { host: "https://eu.i.posthog.com", token: `phc_${"0".repeat(44)}`, distinctId: "10000000-0000-4000-8000-000000000001", workspaceId: "20000000-0000-4000-8000-000000000002" },
};

/** The app started, built with `flag`, on a cloud workspace. */
const start = async (flag: string | undefined) => {
  vi.resetModules();
  vi.stubEnv("EXPO_PUBLIC_FLEETD_SHARE_USAGE", flag);
  const device = await import("./metricsDevice");
  device.metrics.show({ hub: STATE.hub, owner: "ada", cloud: true, state: () => STATE });
  device.metrics.live();
  return device;
};

const requests = vi.fn(() => Promise.resolve(new Response()));
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", requests);
  requests.mockClear();
  disk.clear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each([undefined, "", "0"])("a build without the flag (%j) keeps and sends nothing, even switched on", async (flag) => {
  const { metrics, setShareUsage } = await start(flag);
  setShareUsage(true);
  metrics.did("approval_answered");
  expect(metrics.mark()).toBeUndefined();
  await vi.advanceTimersByTimeAsync(5000);
  expect(requests).not.toHaveBeenCalled();
});

it("a build with it sends until the switch is off, which the next start keeps", async () => {
  const first = await start("1");
  expect(first.metrics.mark()).toMatchObject({ release: "0.9.47", map: "ios-131" });
  await vi.advanceTimersByTimeAsync(5000);
  expect(requests).toHaveBeenCalledTimes(1);
  first.setShareUsage(false);
  first.metrics.did("approval_answered");
  const second = await start("1");
  expect(second.metrics.mark()).toBeUndefined();
  await vi.advanceTimersByTimeAsync(5000);
  expect(requests).toHaveBeenCalledTimes(1);
  second.setShareUsage(true);
  await vi.advanceTimersByTimeAsync(5000);
  expect(requests).toHaveBeenCalledTimes(2);
});
