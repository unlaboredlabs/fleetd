// @vitest-environment happy-dom
// Connecting Google in Connections: Google's page opens only from the step that says who the connection runs through;
// leaving the step goes back to the list with Google's button focused; a key Composio refuses says so where it was
// typed; each state of the row says what it is; and several accounts are a row each, one added beside the others.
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
import { usesLine } from "./BotConnections";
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
/** Whether the hub takes another account now, and says which row a sign-in is for. Undefined: one that keeps one alone. */
let several: boolean | undefined;
let me: string | undefined;
let signsIn: string;
let closed: number;
const metrics = vi.fn();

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
  metrics.mockClear();
  openedFor.length = 0;
  [needsKey, admin, closed] = [false, true, 0];
  [several, signsIn, me] = [undefined, "google", undefined];
  (globalThis as { fleetd?: unknown }).fleetd = {
    platform: "linux",
    app: { metrics },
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
const render = async (connect?: "google") => {
  const hub: HubApi = {
    call: (tool, input) => {
      calls.push(tool);
      if (tool === "google_connect") connectInput = input;
      if (tool === "hub_info") return Promise.resolve({ ok: true, output: { version: "1", protocol: 1, busy: [], admin, ...(me === undefined ? {} : { me: { personId: me } }) } });
      if (tool === "mcp_servers_get") return Promise.resolve({ ok: true, output: { global: team, project: [], projects: [], google: { available: true, needsKey, ...(several === undefined ? {} : { several }) } } });
      if (tool === "google_connect") return Promise.resolve({ ok: true, output: { url: GOOGLE_URL, ...(several === undefined ? {} : { server: signsIn }) } });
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
          <ConnectionsSheet connect={connect} onClose={() => (closed += 1)} />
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
/** Every Google row, as its server's name and its address or apps. */
const rows = () => [...document.querySelectorAll<HTMLElement>("[data-named='google']")];
const rowOf = (account: string) => {
  const el = rows().find((x) => x.textContent.includes(account));
  if (el === undefined) throw new Error(`no row for ${account}`);
  return el;
};
/** Opens a row's menu and gives its items. */
const menu = async (of: HTMLElement) => {
  await act(async () => {
    [...of.querySelectorAll<HTMLButtonElement>("button")].at(-1)?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await Promise.resolve();
  });
  await settle();
  return [...document.querySelectorAll<HTMLElement>("[role='menuitem']")];
};
const pick = async (of: HTMLElement, label: string) => {
  const item = (await menu(of)).find((i) => i.textContent === label);
  if (item === undefined) throw new Error(`no menu item ${label}`);
  await click(item);
};
/** The hub says a sign-in moved: the list is read again. */
let heardSeq = 100;
const heard = async (now: McpServer[]) => {
  team = now;
  await act(async () => {
    heardSeq += 1;
    listener({ t: "event", event: { seq: heardSeq, at: AT, type: "mcp.oauth", summary: "", data: {} } });
    await new Promise((r) => setTimeout(r, 150));
  });
  await settle();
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
  await click(button("Connect Google", row()));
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
  await click(button("signedInAt" in oauth ? "Reconnect" : "Connect Google", row()));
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
    await click(button("Connect Google", row()));
    expect(step()).toBe("connect");
    await go();
    expect(document.querySelector("[data-screen='connections']")).not.toBeNull();
    expect(document.activeElement).toBe(button("Connect Google", row()));
  }
  expect(closed).toBe(0);
  expect(opened).toEqual([]);
});

it("asks a self-hosted workspace for its key first, says when it's refused, then shows the connect step", async () => {
  needsKey = true;
  await render();
  await click(button("Connect Google", row()));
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
  await click(button("Connect Google", row()));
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
  expect(metrics).not.toHaveBeenCalled();

  team = [google({ ...signedIn, signingIn: true })];
  await click(button("Continue to Google"));
  await heard({ signingIn: false, signedInAt: "2026-12-20T11:00:00.000Z", account: "work@example.com" });
  expect(document.querySelector("[data-google]")).toBeNull();
  expect(row().textContent).toContain("work@example.com");
  expect(metrics.mock.calls).toEqual([["hub", "account_connected"]]);
});

it("says on the row whose account it is, which apps weren't allowed, and when it needs a new sign-in", async () => {
  team = [google(signedIn)];
  await render();
  expect(row().textContent).toContain("sam@example.com");
  // One that works says nothing more: its switch is on.
  expect(row().querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("true");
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

const LATER = "2026-12-20T11:00:00.000Z";
const work = (oauth: Partial<NonNullable<McpServer["oauth"]>> = {}, more: Partial<McpServer> = {}) => google({ ...signedIn, account: "work@example.com", ...oauth }, { name: "google-2", ...more });

it("adds a second account from the first one's menu, and then shows a row for each by its address", async () => {
  [several, signsIn, team] = [true, "google-2", [google(signedIn)]];
  await render();
  await pick(rowOf("sam@example.com"), "Add another account");
  expect(step()).toBe("connect");
  await click(button("Continue to Google"));
  // Asked for as another account: the one connected isn't the one signed in again.
  expect(connectInput).toMatchObject({ add: true });
  expect(connectInput).not.toHaveProperty("server");
  await heard([google(signedIn), google({ status: "signed_out", signingIn: true }, { name: "google-2" })]);
  expect(step()).toBe("waiting");
  await heard([google(signedIn), work({ signedInAt: LATER })]);
  expect(step()).toBeUndefined();
  expect(rows().map((x) => x.dataset["account"])).toEqual(["google", "google-2"]);
  expect(rows()[0]?.textContent).toContain("sam@example.com");
  expect(rows()[1]?.textContent).toContain("work@example.com");
});

it("signs in again the row it was pressed on, by name, and comes back to that row", async () => {
  [several, signsIn] = [true, "google-2"];
  team = [google(signedIn), work({ status: "signed_out", problem: "Google ended this sign-in." })];
  await render();
  await click(button("Reconnect", rowOf("work@example.com")));
  await click(button("Continue to Google"));
  expect(connectInput).toMatchObject({ server: "google-2" });
  expect(connectInput).not.toHaveProperty("add");
  await click(button("Cancel"));
  expect(document.activeElement).toBe(button("Reconnect", rowOf("work@example.com")));
});

it("names the row it signs in again while no account can be added, and offers no other", async () => {
  [several, signsIn] = [false, "google-2"];
  const ended = { status: "signed_out" as const, problem: "Google ended this sign-in." };
  team = [work(ended)];
  await render();
  expect((await menu(row())).map((i) => i.textContent)).not.toContain("Add another account");
  await click(button("Reconnect", row()));
  await click(button("Continue to Google"));
  expect(connectInput).toMatchObject({ server: "google-2" });
  expect(connectInput).not.toHaveProperty("add");
  await heard([work({ ...ended, signingIn: true })]);
  expect(step()).toBe("waiting");
  await heard([work({ signedInAt: LATER })]);
  expect(step()).toBeUndefined();
});

it("asks for a first account with neither a name nor an addition while none can be added", async () => {
  several = false;
  await render();
  await click(button("Connect Google", row()));
  await click(button("Continue to Google"));
  expect(connectInput).not.toHaveProperty("server");
  expect(connectInput).not.toHaveProperty("add");
});

it("ends an added sign-in that was an address already connected: that row is signed in again, and there is no second", async () => {
  [several, signsIn, team] = [true, "google-2", [google(signedIn)]];
  await render();
  await pick(row(), "Add another account");
  await click(button("Continue to Google"));
  await heard([google(signedIn), google({ status: "signed_out", signingIn: true }, { name: "google-2" })]);
  await heard([google({ ...signedIn, signedInAt: LATER })]);
  expect(step()).toBeUndefined();
  expect(rows()).toHaveLength(1);
});

it("says so when a row signed out picked another row's account, and that row still needs its own", async () => {
  [several, signsIn] = [true, "google-2"];
  const ended = { status: "signed_out" as const, problem: "Google ended this sign-in." };
  team = [google(signedIn), work(ended)];
  await render();
  await click(button("Reconnect", rowOf("work@example.com")));
  await click(button("Continue to Google"));
  await heard([google(signedIn), work({ ...ended, signingIn: true })]);
  await heard([google({ ...signedIn, signedInAt: LATER }), work({ ...ended, problem: "sam@example.com is already connected here." })]);
  expect(step()).toBe("connect");
  expect(document.body.textContent).toContain("sam@example.com is already connected here.");
});

it("isn't ended by someone else's sign-in that finishes meanwhile: theirs that failed says so", async () => {
  [several, signsIn, me] = [true, "google-2", "person-sam"];
  const mine = google(signedIn, { connectedBy: "person-sam" });
  const theirs = google({ ...signedIn, account: "kai@example.com", signedInAt: LATER }, { name: "google-3", connectedBy: "person-kai" });
  const added = (oauth: Partial<NonNullable<McpServer["oauth"]>>) => google({ status: "signed_out", ...oauth }, { name: "google-2" });
  team = [mine];
  await render();
  await pick(row(), "Add another account");
  await click(button("Continue to Google"));
  await heard([mine, added({ signingIn: true }), theirs]);
  expect(step()).toBe("waiting");
  await heard([mine, added({ problem: "Google sign-in was cancelled." }), theirs]);
  expect(step()).toBe("connect");
  expect(document.body.textContent).toContain("Google sign-in was cancelled.");
  await click(button("Cancel"));

  // The same for one that was to sign a connected row in again, which stays connected and has no problem to show.
  signsIn = "google";
  await heard([google({ ...signedIn, missing: ["Drive"] }, { connectedBy: "person-sam" })]);
  await click(button("Sign in again", row()));
  await click(button("Continue to Google"));
  await heard([google({ ...signedIn, missing: ["Drive"], signingIn: true }, { connectedBy: "person-sam" })]);
  await heard([google({ ...signedIn, missing: ["Drive"] }, { connectedBy: "person-sam" }), theirs]);
  expect(step()).toBe("connect");
  expect(document.body.textContent).toContain("sam@example.com is still connected.");
  expect(metrics).not.toHaveBeenCalled();
});

it("shows no row for an account added and never signed in while another is there", async () => {
  several = true;
  team = [google(signedIn), google({ status: "signed_out", problem: "You closed Google's page." }, { name: "google-2" })];
  await render();
  expect(rows()).toHaveLength(1);
  act(() => root.unmount());
  // Alone it is Google's Connect.
  root = createRoot(host);
  team = [google({ status: "signed_out" }, { name: "google-2" })];
  await render();
  expect(button("Connect Google", row())).toBeDefined();
});

it("names the address when it disconnects one of two", async () => {
  [several, team] = [true, [google(signedIn), work()]];
  await render();
  await pick(rowOf("work@example.com"), "Disconnect");
  expect(document.body.textContent).toContain("Disconnect work@example.com?");
});

it("offers a hub that keeps one account only to use another in its place, and sends it no name", async () => {
  team = [google(signedIn)];
  await render();
  const labels = (await menu(row())).map((i) => i.textContent);
  expect(labels).toContain("Use another account");
  expect(labels).not.toContain("Add another account");
  await click([...document.querySelectorAll<HTMLElement>("[role='menuitem']")].find((i) => i.textContent === "Use another account") ?? row());
  await click(button("Continue to Google"));
  expect(connectInput).not.toHaveProperty("server");
  expect(connectInput).not.toHaveProperty("add");
});

it("names each of several accounts by its address in the strip and on a bot's page", () => {
  const bot = { machineId: "m1", projectId: "p1" };
  const elsewhere = [{ machineId: "m1", projectId: "p2" }];
  expect(connectedOf([google(signedIn), work()], [], undefined)).toMatchObject([
    { key: "google:google", label: "sam@example.com" },
    { key: "google:google-2", label: "work@example.com" },
  ]);
  expect(usesLine([google(signedIn), work()], bot)).toBe("sam@example.com, work@example.com");
  expect(usesLine([google(signedIn), work({}, { projects: elsewhere })], bot)).toBe("Google");
});

it("opens at Google's step when a bot asked for it, and closes with it", async () => {
  await render("google");
  expect(document.querySelector("[data-google='connect']")).not.toBeNull();
  await click(button("Cancel"));
  expect(closed).toBe(1);
});

it("opens at the account's page when it is connected but off", async () => {
  team = [google(signedIn, { enabled: false })];
  await render("google");
  expect(document.querySelector("[data-google]")).toBeNull();
  expect(document.body.textContent).toContain("Bots can use it");
});
