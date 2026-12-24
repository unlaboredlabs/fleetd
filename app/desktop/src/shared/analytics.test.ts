import { createServer } from "node:http";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { allowedEvent, analyticsGrant, analyticsKey } from "./analytics";
import { AppMetrics, liveGrant } from "./appMetrics";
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
    expect(analyticsGrant({ ...grant, host: "https://elsewhere.example" })).toBe(false);
    expect(analyticsGrant({ ...grant, distinctId: "private@example.org" })).toBe(false);
  });
});

afterEach(() => vi.unstubAllGlobals());

describe.each(["desktop", "web"] as const)("%s network boundary", (surface) => {
  it("only sends on a live cloud grant plus yes, and stops on refusal, workspace change or grant loss", async () => {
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
      expect(requests).not.toHaveBeenCalled();
      visit();
      await Promise.all(sends);
      expect(requests.mock.calls[0]?.[0]).toBe("https://eu.i.posthog.com/i/v0/e/");
      expect(received).toHaveLength(3);
      expect(received.join("")).not.toMatch(/private|example|repo|https:/u);
      const event = received.map((body) => JSON.parse(body) as { event: string; properties: Record<string, unknown> }).find((e) => e.event === "$exception");
      expect(event?.properties).toMatchObject({
        test: true, release: app.release, surface, screen: "project",
        $exception_list: [{ type: "TypeError", value: "", stacktrace: { frames: [{ filename: "main.js", lineno: 12, colno: 34 }] } }],
      });
      const { token, distinct_id, $geoip_disable, $process_person_profile, ...props } = event?.properties ?? {};
      expect([token, distinct_id, $geoip_disable, $process_person_profile]).toEqual([grant.token, grant.distinctId, true, false]);
      expect(allowedEvent("$exception", props)).toBe(true);
      const list = props["$exception_list"] as Array<Record<string, unknown>>;
      expect(allowedEvent("$exception", { ...props, $exception_list: [{ ...list[0], message: "private" }] })).toBe(false);
      metrics.error("b", error);
      Object.assign(state, { analytics: undefined });
      visit();
      Object.assign(state, { analytics: grant });
      metrics.update("a", null);
      metrics.update("a", "approval_answered");
      metrics.error("a", error);
      expect(requests).toHaveBeenCalledTimes(3);
    } finally {
      metrics.stop();
      server.close();
      server.closeAllConnections();
    }
  });

  it("bounds slow requests, aborts on opt-out and tolerates blocked fetch", () => {
    const pending: AbortSignal[] = [];
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
      if (init.signal) pending.push(init.signal);
      return new Promise<never>(() => undefined);
    });
    const metrics = new AppMetrics(surface, () => "dev", () => grant);
    metrics.update("a", { key, screen: "general" });
    for (let i = 0; i < 50; i++) metrics.error("a", error);
    expect(pending).toHaveLength(6);
    metrics.update("a", null);
    expect(pending.every((signal) => signal.aborted)).toBe(true);
    vi.stubGlobal("fetch", () => { throw new Error("blocked"); });
    metrics.update("a", { key, screen: "general" });
    metrics.stop();
  });
});
