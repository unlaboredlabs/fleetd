// @vitest-environment happy-dom
// Connecting Google in Connections: Google's page opens only from the step that says who the connection runs through;
// leaving the step goes back to the list with Google's button focused; a key Composio refuses says so where it was
// typed; and each state of the row says what it is.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { McpServer } from "../../../shared/contracts";
import type { HubFrame } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { ConnectionsSheet } from "./ConnectionsSheet";
import { listed } from "./google";
import { connectedOf, customOf } from "./model";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const AT = "2026-12-20T10:00:00.000Z";
const GOOGLE_URL = "https://connect.example.com/link/lk_1";
const KEY = "ak_0123456789abcdef";

let host: HTMLDivElement;
let root: Root;
let opened: string[];
let calls: string[];
let keys: unknown[];
let team: McpServer[];
let needsKey: boolean;
let admin: boolean;
let closed: number;

const google = (oauth: Partial<NonNullable<McpServer["oauth"]>>, more: Partial<McpServer> = {}): McpServer => ({
  scope: { kind: "global" },
  name: "google",
  enabled: true,
  roles: { lead: true, writers: true, reviewers: true },
  transport: { type: "http", url: "https://workspace.google.com/" },
  headers: [],
  provider: "composio",
  oauth: { status: "connected", issuer: "https://accounts.google.com", ...oauth },
  updatedAt: AT,
  ...more,
});
const signedIn = { signedInAt: AT, account: "sam@example.com" };
const APP = "http://127.0.0.1:53111/r/one";
let connectInput: unknown;
const openedFor: (string | null)[] = [];

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  [opened, calls, keys, team] = [[], [], [], []];
  openedFor.length = 0;
  [needsKey, admin, closed] = [false, true, 0];
  (globalThis as { fleetd?: unknown }).fleetd = {
    platform: "linux",
    openExternal: (url: string) => {
      opened.push(url);
      return Promise.resolve({ ok: true });
    },
    signInReturn: () => Promise.resolve(APP),
    signInOpen: (returnTo: string | null, url: string) => {
      opened.push(url);
      openedFor.push(returnTo);
      return Promise.resolve({ ok: true });
    },
    secret: {
      googleKey: (_hub: string, request: { key: string }) => {
        keys.push(request);
        if (request.key !== KEY) return Promise.resolve({ ok: false, error: { code: "invalid", message: "Composio didn't take that key.", fix: "Copy it again." } });
        needsKey = false;
        return Promise.resolve({ ok: true, output: { ok: true } });
      },
    },
  };
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
});

const settle = () => act(async () => new Promise((r) => setTimeout(r, 0)));
let listener: (frame: HubFrame) => void = () => undefined;
const render = async () => {
  const hub: HubApi = {
    call: (tool, input) => {
      calls.push(tool);
      if (tool === "google_connect") connectInput = input;
      if (tool === "hub_info") return Promise.resolve({ ok: true, output: { version: "1", protocol: 1, busy: [], admin } });
      if (tool === "mcp_servers_get") return Promise.resolve({ ok: true, output: { global: team, project: [], projects: [], google: { available: true, needsKey } } });
      if (tool === "google_connect") return Promise.resolve({ ok: true, output: { url: GOOGLE_URL } });
      return Promise.resolve({ ok: false, error: { code: "unknown_tool", message: "no" } });
    },
    subscribe: (l) => ((listener = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  await act(async () => {
    root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(hub)}>
          <ConnectionsSheet onClose={() => (closed += 1)} />
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    listener({ t: "state", state: { phase: "live", hub: "acme.fleetd.dev", protocol: 1 } });
    listener({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects: [], chats: [] } });
    await new Promise((r) => setTimeout(r, 0));
  });
  await settle();
  await settle();
};

const row = () => {
  const el = document.querySelector<HTMLElement>("[data-named='google']");
  if (el === null) throw new Error("no Google row");
  return el;
};
const step = () => document.querySelector("[data-google]")?.getAttribute("data-google");
const button = (name: string, within: ParentNode = document) => {
  const found = [...within.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent.trim() === name || b.getAttribute("aria-label") === name);
  if (found === undefined) throw new Error(`no button ${name}`);
  return found;
};
const click = async (el: HTMLElement) => {
  await act(async () => {
    el.click();
    await Promise.resolve();
  });
  await settle();
};
const type = async (input: HTMLInputElement, text: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
};

it("opens Google only from the step that says what bots get and who the connection runs through", async () => {
  await render();
  expect(row().textContent).toContain("Gmail, Calendar, Drive, Docs, Sheets");
  await click(button("Connect", row()));
  const text = document.querySelector("[data-screen='connections.google']")?.textContent ?? "";
  expect(text).toContain("Connect Google");
  expect(text).toContain("Your bots will be able to use your Gmail, Calendar, Drive, Docs and Sheets.");
  expect(text).toContain("This connection runs through Composio. Read their terms.");
  expect([...document.querySelectorAll("[data-google] a")].map((a) => a.getAttribute("href"))).toEqual(["https://composio.dev", "https://composio.dev/terms"]);
  expect(calls).not.toContain("google_connect");
  expect(opened).toEqual([]);
  await click(button("Continue to Google"));
  expect(calls).toContain("google_connect");
  // The app's own address goes with it: the browser ends there, and only this device finishes the sign-in.
  expect(connectInput).toMatchObject({ returnTo: APP });
  // And its page opens through the app, for the sign-in that ends there.
  expect(opened).toEqual([GOOGLE_URL]);
  expect(openedFor).toEqual([APP]);
  expect(step()).toBe("waiting");
});

it.each([
  ["first sign-in", { status: "signed_out" as const }],
  ["ended sign-in", { ...signedIn, status: "signed_out" as const }],
])("Cancel restores Google's row (%s)", async (_n, oauth) => {
  team = [google(oauth)];
  await render();
  const before = row().textContent;
  await click(button("signedInAt" in oauth ? "Reconnect" : "Connect", row()));
  team = [google({ ...oauth, signingIn: true })];
  await click(button("Continue to Google"));
  expect(step()).toBe("waiting");
  await act(async () => new Promise((r) => setTimeout(r, 150)));
  await click(button("Cancel"));
  await act(async () => new Promise((r) => setTimeout(r, 150)));
  expect(row().textContent).toBe(before);
});

it("goes back to the list on Cancel, the arrow and Esc, on Google's own button, the sheet still open", async () => {
  await render();
  const leave = [
    () => click(button("Cancel")),
    () => click(button("Back to Connections")),
    async () => {
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await Promise.resolve();
      });
      await settle();
    },
  ];
  for (const go of leave) {
    await click(button("Connect", row()));
    expect(step()).toBe("connect");
    await go();
    expect(document.querySelector("[data-screen='connections']")).not.toBeNull();
    expect(document.activeElement).toBe(button("Connect", row()));
  }
  expect(closed).toBe(0);
  expect(opened).toEqual([]);
});

it("asks a self-hosted workspace for its key first, says when it's refused, then shows the connect step", async () => {
  needsKey = true;
  await render();
  await click(button("Connect", row()));
  expect(step()).toBe("key");
  const field = document.querySelector<HTMLInputElement>("input[aria-label='Composio API key']");
  if (field === null) throw new Error("no key field");
  expect(field.type).toBe("password");
  await type(field, "wrong");
  await click(button("Save"));
  expect(document.body.textContent).toContain("Composio didn't take that key.");
  expect(step()).toBe("key");
  await type(field, KEY);
  await click(button("Save"));
  expect(keys).toEqual([{ key: "wrong" }, { key: KEY }]);
  expect(step()).toBe("connect");
  expect(opened).toEqual([]);
});

it("tells a member that an owner or admin adds the key", async () => {
  [needsKey, admin] = [true, false];
  await render();
  await click(button("Connect", row()));
  expect(document.querySelector("input[aria-label='Composio API key']")).toBeNull();
  expect(document.querySelector("[data-google]")?.textContent).toContain("An owner or admin");
});

it("says a sign-in to another account failed, and which account is still connected", async () => {
  team = [google({ ...signedIn, missing: ["Drive"] })];
  await render();
  await click(button("Sign in again", row()));
  const heard = async (oauth: Partial<NonNullable<McpServer["oauth"]>>) => {
    team = [google({ ...signedIn, ...oauth })];
    await act(async () => {
      seq += 1;
      listener({ t: "event", event: { seq, at: AT, type: "mcp.oauth", summary: "", data: {} } });
      // The app gathers a burst's reads for 100 ms.
      await new Promise((r) => setTimeout(r, 150));
    });
    await settle();
  };
  let seq = 1;
  team = [google({ ...signedIn, missing: ["Drive"], signingIn: true })];
  await click(button("Continue to Google"));
  expect(step()).toBe("waiting");
  await heard({ missing: ["Drive"], signingIn: false });
  expect(step()).toBe("connect");
  expect(document.body.textContent).toContain("sam@example.com is still connected.");

  team = [google({ ...signedIn, signingIn: true })];
  await click(button("Continue to Google"));
  await heard({ signingIn: false, signedInAt: "2026-12-20T11:00:00.000Z", account: "work@example.com" });
  expect(document.querySelector("[data-google]")).toBeNull();
  expect(row().textContent).toContain("work@example.com");
});

it("says on the row whose account it is, which apps weren't allowed, and when it needs a new sign-in", async () => {
  team = [google(signedIn)];
  await render();
  expect(row().textContent).toContain("sam@example.com");
  expect(row().textContent).toContain("Connected");
  act(() => root.unmount());

  root = createRoot(host);
  team = [google({ ...signedIn, missing: ["Calendar", "Drive"] })];
  await render();
  expect(row().textContent).toContain("Calendar and Drive not allowed");
  await click(button("Sign in again", row()));
  expect(step()).toBe("connect");
  act(() => root.unmount());

  root = createRoot(host);
  team = [google({ ...signedIn, status: "signed_out", problem: "Google ended this sign-in." })];
  await render();
  expect(row().textContent).toContain("Sign in needed");
  await click(button("Reconnect", row()));
  expect(step()).toBe("connect");
});

it("counts Google once, never as a custom MCP, and lists names in a sentence", () => {
  const server = google(signedIn);
  expect(connectedOf([server], [], undefined).map((i) => i.label)).toEqual(["Google"]);
  expect(customOf([server], [])).toEqual([]);
  expect(listed(["Drive"])).toBe("Drive");
  expect(listed(["Gmail", "Drive", "Docs"])).toBe("Gmail, Drive and Docs");
});
