// @vitest-environment happy-dom
// Signing in with a person's own OAuth app: a first time asks for the app; when only the address it must allow has
// changed, the step says so, gives the address, fills in the client ID it knows and never asks for the secret it holds.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { McpOauthStartOutput, McpServer } from "../../../shared/contracts";
import type { HubFrame } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { ConnectionsSheet } from "./ConnectionsSheet";
import { SignInDialog } from "./SignIn";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const AT = "2026-12-20T10:00:00.000Z";
const ADDRESS = "https://accounts.fleetd.dev/oauth/return/aHR0cDovL2RldmJveDo0Nzk1Lw";
const AUTHORIZE = "https://github.example.com/login/oauth/authorize?client_id=Iv1.8a61f9b3a7aba766";
const docs: McpServer = {
  scope: { kind: "global" },
  name: "docs",
  enabled: true,
  roles: { lead: true, writers: true, reviewers: true },
  transport: { type: "http", url: "https://mcp.github.example.com/" },
  headers: [],
  oauth: { status: "connected", issuer: "https://github.example.com", signedInAt: AT },
  updatedAt: AT,
};

const signedOut = { status: "signed_out", issuer: "https://github.example.com" };

let host: HTMLDivElement;
let root: Root;
let opened: string[];
let starts: unknown[];
let sealed: { clientId: string; clientSecret: string }[];
let closed: number;
let asked: McpOauthStartOutput;
let server: McpServer | undefined;
let listener: (frame: HubFrame) => void;

const needs = (known?: { clientId: string; secretKept: boolean }): McpOauthStartOutput => ({
  redirectUri: ADDRESS,
  needsClient: { issuer: "https://github.example.com", boxPubKey: "PLbT6u/TjE7fUmFDY/LwzCP3+H8lWoWn974ap9elY2c=", ...(known === undefined ? {} : { known }) },
});

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  [opened, starts, sealed, closed] = [[], [], [], 0];
  (globalThis as { fleetd?: unknown }).fleetd = {
    platform: "linux",
    signInReturn: () => Promise.resolve(null),
    signInOpen: (_returnTo: string | null, url: string) => {
      opened.push(url);
      return Promise.resolve({ ok: true });
    },
    secret: {
      mcpServer: () => {
        server = { ...docs, oauth: signedOut };
        return Promise.resolve({ ok: true, output: { server } });
      },
      mcpOauthClient: (_hub: string, request: { clientId: string; clientSecret: string }) => {
        sealed.push({ clientId: request.clientId, clientSecret: request.clientSecret });
        return Promise.resolve({ ok: true, output: { redirectUri: ADDRESS, authorizeUrl: AUTHORIZE } });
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
const render = async (view: "signin" | "connections" | "settings" = "signin", connect?: "notion") => {
  server = view === "signin" ? docs : undefined;
  const hub: HubApi = {
    call: (tool, input) => {
      if (tool === "mcp_servers_get") return Promise.resolve({ ok: true, output: { global: server === undefined ? [] : [server], project: [], projects: [] } });
      if (tool === "mcp_server_test") return Promise.resolve({ ok: true, output: { machineId: "devbox", result: { tools: [{ name: "read" }] } } });
      if (tool === "mcp_oauth_start") {
        starts.push(input);
        return Promise.resolve({ ok: true, output: asked });
      }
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
          {view !== "signin" ? <ConnectionsSheet connect={connect} inline={view === "settings"} onClose={() => (closed += 1)} /> : <SignInDialog server={docs} onClose={() => (closed += 1)} onSignedIn={() => undefined} />}
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    listener({ t: "state", state: { phase: "live", hub: "devbox:4795", protocol: 1 } });
    listener({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects: [], chats: [] } });
    await new Promise((r) => setTimeout(r, 0));
  });
  await settle();
};

const button = (name: string) => {
  const found = [...document.querySelectorAll<HTMLButtonElement>("button")].findLast((b) => b.textContent.trim() === name || b.getAttribute("aria-label") === name);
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
const field = (label: string) => {
  const el = document.querySelector<HTMLInputElement>(`input[aria-label='${label}']`);
  if (el === null) throw new Error(`no field ${label}`);
  return el;
};
const step = () => document.querySelector("[data-signin]");

it("asks for a person's own app the first time, with nothing filled in", async () => {
  asked = needs();
  await render();
  await click(button("Sign in"));
  expect(step()?.getAttribute("data-signin")).toBe("client");
  expect(step()?.textContent).toContain("github.example.com doesn't let apps sign up by themselves.");
  expect(step()?.textContent).toContain(ADDRESS);
  expect(step()?.textContent).toContain("Client secret (optional)");
  expect(field("Client ID").value).toBe("");
  expect(button("Sign in").disabled).toBe(true);
});

it("says the return address changed, with the client ID filled in and the secret left with the workspace", async () => {
  asked = needs({ clientId: "Iv1.8a61f9b3a7aba766", secretKept: true });
  await render();
  await click(button("Sign in"));
  expect(step()?.getAttribute("data-signin")).toBe("client-address");
  const text = step()?.textContent ?? "";
  expect(text).toContain("fleetd's return address changed. Put this one in your app at github.example.com in place of the old one, then continue.");
  expect(text).toContain(ADDRESS);
  expect(button("Copy")).toBeDefined();
  expect(field("Client ID").value).toBe("Iv1.8a61f9b3a7aba766");
  expect(field("Client secret").value).toBe("");
  expect(text).toContain("fleetd keeps the one it has. Enter one only if github.example.com gave you a new one.");
  expect(text).not.toContain("(optional)");

  // Continue goes on with the ID and no secret, and the service's page opens.
  await click(button("Continue"));
  expect(sealed).toEqual([{ clientId: "Iv1.8a61f9b3a7aba766", clientSecret: "" }]);
  expect(opened).toEqual([AUTHORIZE]);
  expect(step()?.getAttribute("data-signin")).toBe("waiting");
});

it("stops saying it keeps a secret once another client ID is typed, and leaves everything on Not now", async () => {
  asked = needs({ clientId: "Iv1.8a61f9b3a7aba766", secretKept: true });
  await render();
  await click(button("Sign in"));
  await type(field("Client ID"), "Iv1.another");
  expect(step()?.textContent).toContain("Client secret (optional)");
  expect(step()?.textContent).not.toContain("fleetd keeps the one it has.");
  await click(button("Not now"));
  expect(closed).toBe(1);
  expect(starts.length).toBe(1);
  expect(sealed).toEqual([]);
  expect(opened).toEqual([]);
});

it("asks for the secret as before when the workspace holds none for the app", async () => {
  asked = needs({ clientId: "Iv1.8a61f9b3a7aba766", secretKept: false });
  await render();
  await click(button("Sign in"));
  expect(step()?.getAttribute("data-signin")).toBe("client-address");
  expect(field("Client ID").value).toBe("Iv1.8a61f9b3a7aba766");
  expect(step()?.textContent).toContain("Client secret (optional)");
  expect(step()?.textContent).not.toContain("fleetd keeps the one it has.");
});

const addCustom = async (view: "connections" | "settings") => {
  asked = { redirectUri: ADDRESS, authorizeUrl: AUTHORIZE };
  await render(view);
  await click(button("Add a custom MCP"));
  await type(field("URL"), "https://mcp.github.example.com/");
  await type(field("Name"), "docs");
  await click(button("Add and test"));
};

const startCustom = async () => {
  await addCustom("connections");
  // Return to the form, then start sign-in from its prompt.
  await click(button("Not now"));
  expect(document.body.textContent).toContain("docs asks you to sign in.");
  await click(button("Sign in"));
  await click(button("Sign in"));
  expect(opened).toEqual([AUTHORIZE]);
};

const heard = async (seq: number, next: McpServer) => {
  server = next;
  await act(async () => {
    listener({ t: "event", event: { seq, at: AT, type: "mcp.oauth", summary: "", data: {} } });
    // The app batches reads for 100 ms.
    await new Promise((r) => setTimeout(r, 150));
  });
  await settle();
};

it("shows the successful test in Custom MCP when sign-in finishes in the other tab", async () => {
  await startCustom();
  await heard(2, { ...docs, oauth: { ...signedOut, signingIn: true } });
  expect(step()?.textContent).toContain("Finish signing in on github.example.com in your browser.");
  await heard(3, docs);
  expect(button("Done")).toBeDefined();
  expect(document.body.textContent).toContain("Works on devbox: 1 tool.");
  expect(document.body.textContent).not.toContain("asks you to sign in");
  expect([...document.querySelectorAll("button")].some((b) => b.textContent.trim() === "Sign in")).toBe(false);
});

it("keeps the service's refusal in the sign-in dialog", async () => {
  await startCustom();
  await heard(2, { ...docs, oauth: { ...signedOut, problem: "Access was denied." } });
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("Access was denied.");
  expect(button("Sign in").disabled).toBe(false);
  expect(document.querySelector("[data-result='works']")).toBeNull();
});

it.each(["settings", "connections"] as const)("follows a completed sign-in after the waiting dialog closes in %s", async (view) => {
  await addCustom(view);
  await click(button("Sign in"));
  await heard(2, { ...docs, oauth: { ...signedOut, signingIn: true } });
  expect(step()?.getAttribute("data-signin")).toBe("waiting");
  if (view === "settings") {
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    await settle();
  } else await click(button("Stop waiting"));
  expect(step()).toBeNull();
  expect(document.body.textContent).toContain("docs asks you to sign in.");
  await heard(3, docs);
  expect(document.body.textContent).not.toContain("asks you to sign in");
  expect(document.body.textContent).toContain("Works on devbox: 1 tool.");
  expect([...document.querySelectorAll("button")].some((b) => b.textContent.trim() === "Sign in")).toBe(false);
});

it("adds the service a bot asked for and opens its sign-in at once, and leaving it closes the window", async () => {
  asked = { redirectUri: ADDRESS, authorizeUrl: AUTHORIZE };
  await render("connections", "notion");
  for (let i = 0; i < 3; i++) await settle();
  expect(starts).toHaveLength(1);
  expect(opened).toEqual([AUTHORIZE]);
  await click(button("Stop waiting"));
  expect(closed).toBe(1);
});
