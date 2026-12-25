// @vitest-environment happy-dom
// What went wrong in Connections stays said where it happened, and goes once it is put right: a Test's outcome until
// the server is saved again, one asked of a server that is off, Google's kept one after the window reopens, and a
// service that couldn't be saved beside its tile.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { McpServer, McpTestResult } from "../../../shared/contracts";
import type { HubFrame } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { ConnectionsSheet } from "./ConnectionsSheet";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const AT = "2026-12-20T10:00:00.000Z";
const LATER = "2026-12-20T10:05:00.000Z";
const server = (name: string, more: Partial<McpServer> = {}): McpServer => ({
  scope: { kind: "global" },
  name,
  enabled: true,
  roles: { lead: true, writers: true, reviewers: true },
  transport: { type: "http", url: `https://${name}.example.com/mcp` },
  headers: [],
  updatedAt: AT,
  ...more,
});

let root: Root;
let team: McpServer[];
let finds: McpTestResult;
let refuses: string | null;
let saves: number;

beforeEach(() => {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  [team, finds, refuses, saves] = [[], { error: "The server answered 502" }, null, 0];
  (globalThis as { fleetd?: unknown }).fleetd = {
    platform: "linux",
    secret: {
      // A save dates the server anew and drops its failed Test, as the hub does (hub/mcp_servers/tools.ts).
      mcpServer: (_hub: string, input: { name: string; transport: McpServer["transport"] }) => {
        saves += 1;
        if (refuses !== null) return Promise.resolve({ ok: false, error: { code: "invalid", message: refuses, fix: "Remove one first." } });
        const { testFailed: _gone, ...was } = team.find((s) => s.name === input.name) ?? server(input.name);
        const saved: McpServer = { ...was, transport: input.transport, updatedAt: LATER };
        team = [...team.filter((s) => s.name !== input.name), saved];
        return Promise.resolve({ ok: true, output: { server: saved } });
      },
    },
  };
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
});

const settle = () => act(async () => new Promise((r) => setTimeout(r, 0)));
const render = async (connect?: "notion") => {
  let listener: (frame: HubFrame) => void = () => undefined;
  const hub: HubApi = {
    call: (tool, input) => {
      if (tool === "hub_info") return Promise.resolve({ ok: true, output: { version: "1", protocol: 1, busy: [], admin: true } });
      if (tool === "mcp_servers_get") return Promise.resolve({ ok: true, output: { global: team, project: [], projects: [] } });
      if (tool === "mcp_server_test") {
        const { name } = input as { name: string };
        const { error } = finds;
        team = team.map(({ testFailed: _was, ...s }) => (s.name === name && error !== undefined ? { ...s, testFailed: { at: AT, machineId: "devbox", error } } : s));
        return Promise.resolve({ ok: true, output: { machineId: "devbox", result: finds } });
      }
      return Promise.resolve({ ok: false, error: { code: "unknown_tool", message: "no" } });
    },
    subscribe: (l) => ((listener = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  act(() => {
    root.render(<UiProvider><DataProvider layer={createDataLayer(hub)}><ConnectionsSheet connect={connect} onClose={() => undefined} /></DataProvider></UiProvider>);
  });
  await act(async () => {
    listener({ t: "state", state: { phase: "live", hub: "devbox:4795", protocol: 1 } });
    listener({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects: [], chats: [] } });
    await new Promise((r) => setTimeout(r, 0));
  });
  await settle();
  await settle();
};
const button = (name: string) => {
  const b = [...document.querySelectorAll<HTMLButtonElement>("button")].find((x) => x.getAttribute("aria-label") === name || x.textContent.trim() === name);
  if (b === undefined) throw new Error(`no button ${name}`);
  return b;
};
const click = async (el: HTMLElement) => {
  act(() => el.click());
  await settle();
  await settle();
};
const choose = async (row: string, item: string) => {
  act(() => void button(`${row}: more`).dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" })));
  await settle();
  const found = [...document.querySelectorAll<HTMLElement>("[role='menuitem']")].find((x) => x.textContent === item);
  if (found === undefined) throw new Error(`no ${item}`);
  await click(found);
};
const type = (label: string, text: string) =>
  act(() => {
    const el = document.querySelector<HTMLInputElement>(`input[aria-label='${label}']`);
    if (el === null) throw new Error(`no field ${label}`);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
const row = (name: string) => document.querySelector<HTMLElement>(`[data-screen='connections'] li[data-key=':${name}']`);
const said = (name: string) => row(name)?.querySelector("[role='status']")?.textContent ?? null;

it("drops a failed Test from the row once the server is saved again and works", async () => {
  team = [server("docs")];
  await render();
  await choose("docs", "Test");
  expect(said("docs")).toBe("Failed on devbox: The server answered 502.");
  await choose("docs", "Edit");
  type("URL", "https://docs.example.com/v2/mcp");
  finds = { tools: [{ name: "search" }] };
  await click(button("Save and test"));
  await click(button("Done"));
  expect(row("docs")).not.toBeNull();
  expect(said("docs")).toBeNull();
  expect(() => button("Test again")).toThrow();
});

it("says what a Test of a server that is off found, and leaves it off", async () => {
  team = [server("docs", { enabled: false })];
  await render();
  expect(said("docs")).toBeNull();
  await choose("docs", "Test");
  expect(said("docs")).toBe("Failed on devbox: The server answered 502.");
  expect(button("Test again")).toBeDefined();
  expect(row("docs")?.querySelector("[role='switch']")?.getAttribute("aria-checked")).toBe("false");
  finds = { tools: [{ name: "search" }] };
  await click(button("Test again"));
  expect(said("docs")).toBeNull();
  expect(row("docs")?.textContent).toContain("Works, 1 tool");
});

it("still says a Google account's failed Test after the window is opened again", async () => {
  team = [
    server("google", {
      provider: "composio",
      oauth: { status: "connected", issuer: "https://accounts.google.com", signedInAt: AT, account: "sam@example.com" },
      testFailed: { at: AT, machineId: "hosted", error: "This month's Google calls are used up." },
    }),
  ];
  await render();
  expect(said("google")).toBe("Last Test failed: This month's Google calls are used up.");
  finds = {};
  await click(button("Test again"));
  expect(said("google")).toBeNull();
});

it.each([
  ["a search of the list", 10],
  ["More to connect", 1],
])("says beside its tile why a service couldn't be added, from %s", async (_where, many) => {
  team = Array.from({ length: many }, (_, i) => server(`docs-${String(i)}`));
  refuses = "The team has 50 MCP servers.";
  await render();
  if (many > 1) type("Search connections", "notion");
  await click(button("Connect Notion"));
  expect(saves).toBe(1);
  const tiles = button("Connect Notion").closest("section");
  expect(tiles?.querySelector("[role='alert']")?.textContent).toBe("Notion didn't connect. The team has 50 MCP servers. Remove one first.");
});

it("says why a service a chat asked for couldn't be added, over a list with no tile of it", async () => {
  team = Array.from({ length: 4 }, (_, i) => server(`docs-${String(i)}`));
  refuses = "The team has 50 MCP servers.";
  await render("notion");
  expect(saves).toBe(1);
  expect(() => button("Connect Notion")).toThrow();
  expect(document.querySelector("[role='alert']")?.textContent).toBe("Notion didn't connect. The team has 50 MCP servers. Remove one first.");
});
