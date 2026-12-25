import { createServer } from "node:http";
import { once } from "node:events";
import { readdirSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { allowedEvent } from "./analytics";
import { AppMetrics } from "./appMetrics";
import { reportOf } from "./errorReport";
import { analyticsKey, liveGrant } from "./metricsGrant";
import type { AppAnalytics, AppErrorReport } from "./contracts";
import type { HubState } from "./hub";

const grant: AppAnalytics = {
  host: "https://eu.i.posthog.com", token: `phc_${"0".repeat(44)}`, test: true,
  distinctId: "10000000-0000-4000-8000-000000000001", workspaceId: "20000000-0000-4000-8000-000000000002",
};
const key = analyticsKey(grant);
const service = { surface: "service", release: "dev" };
const app = { surface: "web", workspace_id: grant.workspaceId, release: "0.9.47+20261126.6e5d851" };
const error: AppErrorReport = {
  build: app.release, platform: "web", message: "Uncaught error: TypeError: private@example.org",
  stack: "at private (https://app.fleetd.dev/assets/main-12345678.js:12:34)\nat private (/Users/private/repo/code.js:4:5)",
  at: new Date().toISOString(), fatal: false, wide: false, window: "1x1", screen: "/private",
};

describe("the cloud and app event contract", () => {
  it.each([
    ["app_opened", app], ["screen_opened", { ...app, screen: "project" }], ["approval_answered", app], ["account_connected", app],
    ["signed_in", { ...service, method: "apple" }], ["sign_up_completed", { ...service, method: "email", utm_source: "test" }],
    ["workspace_created", { ...service, kind: "first" }], ["first_bot_created", service], ["first_message_sent", service],
    ["first_agent_started", { ...service, kind: "agent" }], ["first_merged_change", service],
    ["first_payment_completed", { ...service, payment_kind: "topup" }], ["plan_ended", { ...service, plan: "team", end_reason: "deleted" }],
  ] as const)("rejects an extra field on %s", (event, properties) => {
    expect(allowedEvent(event, properties)).toBe(true);
    expect(allowedEvent(event, { ...properties, name: "private" })).toBe(false);
  });

  it("rejects new names, free text in known fields and arbitrary destinations", () => {
    expect(allowedEvent("constructor", app)).toBe(false);
    expect(allowedEvent("file_opened", app)).toBe(false);
    expect(allowedEvent("screen_opened", { ...app, screen: "/chat/private" })).toBe(false);
    expect(allowedEvent("sign_up_completed", { ...service, method: "email", utm_term: "private@example.org" })).toBe(false);
    const state = { phase: "live", hub: "cloud", protocol: 1 } as const;
    expect(liveGrant(true, { ...state, analytics: { ...grant, host: "https://elsewhere.example" } as unknown as AppAnalytics })).toBeUndefined();
    expect(liveGrant(true, { ...state, analytics: { ...grant, distinctId: "private@example.org" } })).toBeUndefined();
  });
});

it("takes a phone's error by its place in the bundle alone, and only from a phone", () => {
  const frame = { platform: "hermes", lang: "javascript", filename: "main.jsbundle", function: "?", colno: 4242, in_app: true, chunk_id: "ios-131" };
  const allowed = (fields: object = {}, surface = "phone") => allowedEvent("$exception", {
    ...app, surface, screen: "project",
    $exception_list: [{ type: "TypeError", value: "", mechanism: { handled: false, synthetic: false }, stacktrace: { type: "raw", frames: [{ ...frame, ...fields }] } }],
  });
  expect(allowed()).toBe(true);
  expect(allowed({ chunk_id: "0123456789abcdef".repeat(2) })).toBe(true);
  for (const fields of [{ function: "secretProject" }, { filename: "/var/mobile/Ada/main.jsbundle" }, { chunk_id: "ada-131" }, { source: "private" }]) expect(allowed(fields)).toBe(false);
  expect(allowed({}, "web")).toBe(false);
});

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

// build:web runs this against every chunk it just built. The unit suite always
// covers a hash that makes the scrubber treat the whole name as a possible token.
const longName = "ConnectionsSheet-Cx8yKUkj.js";
const files = process.env["FLEETD_CHECK_WEB_ASSETS"] === "1"
  ? readdirSync("out/web/assets").filter((file) => file.endsWith(".js"))
  : [longName];
it.each(files)("keeps web bundle positions through scrubbing and event validation for %s", (file) => {
  vi.useFakeTimers();
  const requests = vi.fn((_url: string, _init: RequestInit) => Promise.resolve(new Response()));
  vi.stubGlobal("fetch", requests);
  const build = "abcd".repeat(10);
  const metrics = new AppMetrics("web", () => build, () => grant);
  metrics.update("a", { key, screen: "general" });
  const stack = `at private (https://private.example/assets/${file}:12:34)`;
  const report = reportOf({ what: "Uncaught error", error: { message: "private", stack }, window: { width: 1, height: 1 } }, { platform: "web", build }, 0);
  if (file === longName) {
    expect(report.stack).toContain("/assets/[redacted].js:12:34");
    expect(JSON.stringify(report)).not.toContain("ConnectionsSheet");
  }
  metrics.error("a", report);
  vi.advanceTimersByTime(1000);
  const body = requests.mock.calls[0]?.[1].body;
  if (typeof body !== "string") throw new Error("Missing analytics batch");
  expect(body).not.toContain("private");
  const filename = file.replace(/-[\w-]{8}\.js$/u, ".js");
  expect(JSON.parse(body)).toMatchObject({ batch: [{}, {}, {
    event: "$exception", properties: { $exception_list: [{ stacktrace: { frames: [{ filename, lineno: 12, colno: 34 }] } }] },
  }] });
});

it.each(["abcdef1234", "abcd".repeat(10)])("keeps the web release %s and only known lazy chunk positions", (build) => {
  vi.useFakeTimers();
  const requests = vi.fn((_url: string, _init: RequestInit) => Promise.resolve(new Response()));
  vi.stubGlobal("fetch", requests);
  const metrics = new AppMetrics("web", () => build, () => grant);
  metrics.update("a", { key, screen: "hub.billing" });
  const stack = ["Billing-CO2JtoI1", "Vault-Bo4Mz-eK", "shell-12345678", "Private-12345678"]
    .map((name) => `at private (https://private.example/assets/${name}.js:12:34)`).join("\n");
  metrics.error("a", reportOf({ what: "Uncaught error", error: { message: "private", stack }, window: { width: 1, height: 1 } }, { platform: "web", build }, 0));
  vi.advanceTimersByTime(1000);
  const body = requests.mock.calls[0]?.[1].body;
  if (typeof body !== "string") throw new Error("Missing analytics batch");
  expect(body).not.toMatch(/private|example|CO2JtoI1|Bo4Mz-eK/iu);
  expect(JSON.parse(body)).toMatchObject({ batch: [{}, {}, {
    event: "$exception", properties: { release: build, $exception_list: [{ stacktrace: {
      frames: ["shell.js", "Vault.js", "Billing.js"].map((filename) => ({ filename, lineno: 12, colno: 34 })),
    } }] },
  }] });
});

describe.each(["desktop", "web"] as const)("%s network boundary", (surface) => {
  it("sends only with a live cloud grant and stops on refusal, workspace change or grant loss", async () => {
    const received: string[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk: Buffer) => { body += chunk.toString(); });
      req.on("end", () => { received.push(body); res.end(); });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("No port");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const real = fetch;
    const sends: Promise<Response>[] = [];
    const requests = vi.fn((url: string, init: RequestInit) => {
      const sent = real(`http://127.0.0.1:${address.port}/`, init);
      sends.push(sent);
      return sent;
    });
    vi.stubGlobal("fetch", requests);
    let cloud = false;
    const state: HubState = { phase: "live", hub: "https://workspace.example", protocol: 1 };
    const metrics = new AppMetrics(surface, () => app.release, () => liveGrant(cloud, state));
    const visit = () => {
      metrics.update("a", { key, screen: "project" });
      metrics.error("a", error);
    };
    try {
      visit(); // Self-hosted, even if it supplies an imitation of the cloud's word.
      Object.assign(state, { analytics: grant });
      visit();
      cloud = true;
      metrics.update("a", null);
      metrics.error("a", error);
      metrics.update("a", "account_connected");
      vi.advanceTimersByTime(2000);
      expect(requests).not.toHaveBeenCalled();
      visit();
      expect(requests).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1000);
      await Promise.all(sends);
      expect(requests.mock.calls[0]?.[0]).toBe("https://eu.i.posthog.com/batch/");
      expect(received).toHaveLength(1);
      expect(received.join("")).not.toMatch(/private|example|repo|https:/u);
      const { batch, api_key } = JSON.parse(received[0] ?? "") as { api_key: string; batch: Array<{ event: string; properties: Record<string, unknown> }> };
      expect(api_key).toBe(grant.token);
      expect(batch.map((e) => e.event)).toEqual(["app_opened", "screen_opened", "$exception"]);
      const event = batch[2];
      expect(event?.properties).toMatchObject({
        test: true, release: app.release, surface, screen: "project",
        $exception_list: [{ type: "TypeError", value: "", stacktrace: { frames: [{ filename: "main.js", lineno: 12, colno: 34 }] } }],
      });
      const { distinct_id, $geoip_disable, $process_person_profile, ...props } = event?.properties ?? {};
      expect([distinct_id, $geoip_disable, $process_person_profile]).toEqual([grant.distinctId, true, false]);
      expect(allowedEvent("$exception", props)).toBe(true);
      const list = props["$exception_list"] as Array<Record<string, unknown>>;
      expect(allowedEvent("$exception", { ...props, $exception_list: [{ ...list[0], message: "private" }] })).toBe(false);
      metrics.error("b", error);
      metrics.update("a", "account_connected");
      Object.assign(state, { analytics: undefined });
      vi.advanceTimersByTime(1000);
      visit();
      Object.assign(state, { analytics: grant });
      visit();
      metrics.update("a", null);
      metrics.update("a", "approval_answered");
      metrics.error("a", error);
      vi.advanceTimersByTime(2000);
      expect(requests).toHaveBeenCalledTimes(1);
    } finally {
      metrics.stop();
      server.close();
      server.closeAllConnections();
    }
  });

  it("bounds slow requests, aborts on opt-out and tolerates blocked fetch", () => {
    vi.useFakeTimers();
    const pending: AbortSignal[] = [];
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
      if (init.signal) pending.push(init.signal);
      return new Promise<never>(() => undefined);
    });
    const metrics = new AppMetrics(surface, () => "dev", () => grant);
    metrics.update("a", { key, screen: "general" });
    for (let i = 0; i < 50; i++) metrics.error("a", error);
    vi.advanceTimersByTime(1000);
    expect(pending).toHaveLength(1);
    metrics.update("a", null);
    expect(pending.every((signal) => signal.aborted)).toBe(true);
    vi.stubGlobal("fetch", () => { throw new Error("blocked"); });
    metrics.update("a", { key, screen: "general" });
    vi.advanceTimersByTime(1000);
    metrics.stop();
  });
});
