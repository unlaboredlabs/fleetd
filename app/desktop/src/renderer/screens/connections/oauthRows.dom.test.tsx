// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { McpServer } from "../../../shared/contracts";
import type { HubFrame } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { ConnectionsSheet } from "./ConnectionsSheet";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux", signInReturn: () => Promise.resolve(null), signInOpen: () => Promise.resolve({ ok: true }) };
});

const at = "2026-12-20T10:00:00.000Z";
const click = async (label: string, within: ParentNode = document) => {
  const button = [...within.querySelectorAll("button")].find((b) => b.textContent.trim() === label);
  if (!button) throw new Error(`No ${label} button`);
  await act(async () => {
    button.click();
    await Promise.resolve();
  });
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
};

it.each([
  ["docs", "https://docs.example.com/mcp", "[data-custom=docs]"],
  ["paper", "https://mcp.paper.design", "[data-named=paper]"],
])("Stop waiting restores the %s row and a later browser finish still connects it", async (name, url, selector) => {
  const oauth = { status: "connected" as const, signedInAt: at, issuer: url };
  const broken = { ...oauth, problem: "Can't renew" };
  let server: McpServer = {
    scope: { kind: "global" }, name, enabled: true, roles: { lead: true, writers: true, reviewers: true },
    transport: { type: "http", url }, updatedAt: at, oauth: broken,
  };
  let listener: (frame: HubFrame) => void = () => undefined;
  const hub: HubApi = {
    call: (tool) => {
      if (tool === "mcp_servers_get") return Promise.resolve({ ok: true, output: { global: [server], project: [], projects: [] } });
      if (tool === "mcp_oauth_start") {
        server = { ...server, oauth: { ...broken, signingIn: true } };
        return Promise.resolve({ ok: true, output: { authorizeUrl: url, redirectUri: "https://app.example.com/oauth/callback" } });
      }
      return Promise.resolve({ ok: false, error: { code: "unknown_tool", message: "no" } });
    },
    subscribe: (l) => ((listener = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const element = (query: string) => {
    const found = document.querySelector<HTMLElement>(query);
    if (!found) throw new Error(`Missing ${query}`);
    return found;
  };
  const row = () => element(selector);
  try {
    act(() => {
      root.render(<UiProvider><DataProvider layer={createDataLayer(hub)}><ConnectionsSheet inline onClose={() => undefined} /></DataProvider></UiProvider>);
    });
    await act(async () => {
      listener({ t: "state", state: { phase: "live", hub: "devbox:4795", protocol: 1 } });
      listener({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects: [], chats: [] } });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    const before = row().textContent;
    expect(before).toContain("Can't renew");
    await click("Sign in", row());
    if (name === "docs") await click("Sign in", element('[role="dialog"]'));
    expect(row().textContent).toContain("Signing in…");
    await click("Stop waiting");
    expect(row().textContent).toBe(before);
    expect(server.oauth?.signingIn).toBe(true);

    server = { ...server, oauth: { ...oauth, signingIn: false, signedInAt: "2026-12-20T10:01:00.000Z" } };
    await act(async () => {
      listener({ t: "event", event: { seq: 2, at, type: "mcp.oauth", summary: "", data: {} } });
      await Promise.resolve();
    });
    // The app batches reads for 100 ms, and a busy machine takes longer to draw what they bring.
    for (let i = 0; i < 100 && row().textContent.includes("Can't renew"); i++) await act(() => new Promise((resolve) => setTimeout(resolve, 30)));
    expect(row().textContent).not.toContain("Sign in");
    expect(row().textContent).not.toContain("Can't renew");
    expect(row().querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("true");
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
