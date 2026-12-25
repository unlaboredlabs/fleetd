// @vitest-environment happy-dom
// The Connections window with many connected: its search field finds a row by two letters, Add has everything there is
// to connect as its own page, and going back finds the list as it was left. Settings alone says where sign-ins return.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { McpServer } from "../../../shared/contracts";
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
const google = server("google", {
  transport: { type: "http", url: "https://workspace.google.com/" },
  provider: "composio",
  oauth: { status: "connected", issuer: "https://accounts.google.com", signedInAt: AT, account: "sam@example.com" },
});
const MANY = [google, ...["asana", "crm", "docs", "files", "linear", "mail", "sentry", "stripe", "tracker"].map((n) => server(n))];

let root: Root;
let saved: unknown[];
beforeEach(() => {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  saved = [];
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
});

const settle = () => act(async () => new Promise((r) => setTimeout(r, 0)));
const render = async (team: McpServer[], inline = false) => {
  let listener: (frame: HubFrame) => void = () => undefined;
  const hub: HubApi = {
    call: (tool, input) => {
      if (tool === "mcp_server_set") saved.push(input);
      if (tool === "mcp_server_remove") {
        team.splice(team.findIndex((t) => t.name === (input as { name: string }).name), 1);
        return Promise.resolve({ ok: true, output: {} });
      }
      if (tool === "hub_info") return Promise.resolve({ ok: true, output: { version: "1", protocol: 1, busy: [], admin: true } });
      if (tool === "sign_ins_get") return Promise.resolve({ ok: true, output: { returnPage: true, returnPageUrl: "https://return.example/oauth/return" } });
      if (tool === "mcp_servers_get") return Promise.resolve({ ok: true, output: { global: [...team], project: [], projects: [], google: { available: true, needsKey: false, several: true } } });
      return Promise.resolve({ ok: false, error: { code: "unknown_tool", message: "no" } });
    },
    subscribe: (l) => ((listener = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  act(() => {
    root.render(<UiProvider><DataProvider layer={createDataLayer(hub)}><ConnectionsSheet inline={inline} onClose={() => undefined} /></DataProvider></UiProvider>);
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
};
const field = () => document.querySelector<HTMLInputElement>("input[type='search']");
const type = (text: string) =>
  act(() => {
    const el = field();
    if (el === null) throw new Error("no search field");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
const names = () => [...document.querySelectorAll("[data-screen='connections'] li[data-key][aria-label]")].map((x) => x.getAttribute("aria-label"));
const key = (k: string) => act(() => void document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })));

it("finds one of many by two letters, and comes back to the search from its page", async () => {
  await render(MANY);
  expect(document.activeElement).toBe(field());
  type("st");
  expect(names()).toEqual(["stripe"]);
  key("Enter");
  await settle();
  expect(document.querySelector("[data-screen='connections']")).toBeNull();
  await click(button("Back to Connections"));
  expect(field()?.value).toBe("st");
  expect(names()).toEqual(["stripe"]);
  // Escape empties the field before it closes anything.
  act(() => field()?.focus());
  key("Escape");
  expect(names()).toHaveLength(MANY.length);
});

it("adds from its own page, a second Google account too, and goes back to the list where it was", async () => {
  await render(MANY);
  const body = document.querySelector<HTMLElement>("[data-body]");
  if (body === null) throw new Error("no list");
  body.scrollTop = 120;
  await click(button("Add"));
  expect(document.querySelector("[data-screen='connections.add']")).not.toBeNull();
  expect(document.activeElement).toBe(field());
  await click(button("Add another Google account"));
  expect(document.querySelector("[data-google]")).not.toBeNull();
  await click(button("Back to what you can add"));
  expect(document.activeElement).toBe(button("Add another Google account"));
  await click(button("Back to Connections"));
  expect(document.querySelector<HTMLElement>("[data-body]")?.scrollTop).toBe(120);
  expect(document.activeElement).toBe(button("Add"));
  expect(saved).toEqual([]);
});

it("finds what isn't connected in what can be added, by the same field", async () => {
  await render(MANY);
  type("noti");
  expect(document.querySelector("[role='status']")?.textContent).toContain("Nothing connected is called “noti”.");
  expect(button("Connect Notion")).toBeDefined();
  type("goo");
  expect(names()).toEqual(["Google"]);
  expect(button("Add another Google account")).toBeDefined();
  // What isn't there at all is added by its address.
  type("zzz");
  expect(names()).toEqual([]);
  expect(button("Add a custom MCP")).toBeDefined();
});

it("shows every service once the last connection is gone, whatever was searched for on Add before", async () => {
  const team = [server("docs")];
  await render(team);
  await click(button("Add"));
  type("pap");
  expect(() => button("Connect Notion")).toThrow();
  await click(button("Back to Connections"));
  act(() => void button("docs: more").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" })));
  await settle();
  const item = [...document.querySelectorAll<HTMLElement>("[role='menuitem']")].find((x) => x.textContent === "Disconnect");
  if (item === undefined) throw new Error("no Disconnect");
  await click(item);
  await click(button("Disconnect"));
  await settle();
  expect(team).toEqual([]);
  expect(field()).toBeNull();
  expect(button("Connect Notion")).toBeDefined();
});

it("has no search field while the list is short, and shows what else there is under one or two", async () => {
  await render([google]);
  expect(field()).toBeNull();
  expect(button("Connect Notion")).toBeDefined();
});

it.each([
  ["Settings", true],
  ["the window", false],
])("where sign-ins come back, in %s: %s", async (_where, inline) => {
  await render([google], inline);
  expect(document.querySelector("[data-sign-ins]") !== null).toBe(inline);
});

it("offers what anyone may want first, and Custom MCP last, for developers", async () => {
  // Under one connected, a few more to connect: none of them for developers alone.
  await render([server("docs")]);
  expect(button("Connect Notion")).toBeDefined();
  expect(document.body.textContent).not.toMatch(/Tailscale|Custom MCP/);
  await render(MANY);
  await click(button("Add"));
  const page = document.querySelector("[data-screen='connections.add']")?.textContent ?? "";
  expect(page.indexOf("For developers")).toBeGreaterThan(page.indexOf("Connect Notion"));
  expect(page.indexOf("Any other tool, by its address")).toBeGreaterThan(page.indexOf("For developers"));
});
