// @vitest-environment happy-dom
// GitCafe's and Origin's cards and pages: a key goes to main and never into a call; a no says what to do where it was
// typed; a guide left half-way opens at the step that is left; Disconnect says what stops, then stays until the hub
// says the app is gone; and neither a cloud workspace nor a hub from before these calls shows a card.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HostApp } from "../../../shared/contracts";
import type { HubFrame } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { ConnectionsSheet } from "../connections/ConnectionsSheet";
import { AddProjectScreen } from "../projects/AddProjectScreen";
import { openAddProject, setAdding } from "../projects/store";
import { GitHosts } from "./GitHosts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const AT = "2026-12-23T10:00:00.000Z";
const PEM = "-----BEGIN EC PRIVATE KEY-----\nabc\n-----END EC PRIVATE KEY-----";
const UNINSTALL = "https://cafe.example/acme/apps";
const app = (more: Partial<HostApp> = {}): HostApp => ({ host: "gitcafe", name: "GitCafe", appId: "app_1", keyId: "fleetd-1", slug: "fleetd", createdAt: AT, state: "connected", account: "acme", uninstallUrl: UNINSTALL, ...more });
const setup = app({ state: "setup", installUrl: "https://cafe.example/apps/fleetd/install" });
const leaving = (said: string): HostApp => app({ state: "disconnecting", disconnect: { startedAt: AT, stillInstalled: true, machinesHolding: [], said } });
const ORIGIN = app({ host: "origin", name: "Origin", appId: "app_2" });

let host: HTMLDivElement;
let root: Root;
let opened: string[];
let calls: { tool: string; input: unknown }[];
let sealed: unknown[];
let apps: HostApp[];
let answers: Record<string, () => unknown>;
let no: Record<string, string>;
/** What a fleetd cloud workspace says it leaves out. */
let leftOut: string[] | undefined;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  [opened, calls, sealed, apps, answers, no] = [[], [], [], [], {}, {}];
  leftOut = undefined;
  (globalThis as { fleetd?: unknown }).fleetd = {
    platform: "linux",
    system: { hostName: () => Promise.resolve("devbox") },
    openExternal: (url: string) => (opened.push(url), Promise.resolve({ ok: true })),
    secret: {
      hostAppKey: (_hub: string, request: { key: string }) => {
        sealed.push(request);
        if (request.key !== PEM) return Promise.resolve({ ok: false, error: { code: "invalid", message: "That isn't a private key file." } });
        apps = [setup];
        return Promise.resolve({ ok: true, output: { app: setup } });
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
let layer: ReturnType<typeof createDataLayer>;
let listener: (frame: HubFrame) => void = () => undefined;
const render = async (view = <GitHosts />, hubName = "devbox:4795") => {
  const reply = (tool: string): unknown => {
    if (answers[tool] !== undefined) return answers[tool]();
    if (tool === "hub_info") return { version: "1", protocol: 1, busy: [], admin: true, ...(leftOut === undefined ? {} : { leftOut }) };
    if (tool === "host_app_get") return { apps };
    if (tool === "host_app_repos") return { repos: [{ repo: "git.cafe/acme/shop", url: "https://cafe.example/acme/shop.git", private: true }], refused: [{ repo: "git.cafe/acme/site", why: "This repo lives on GitHub. Add it from there." }] };
    if (tool === "host_app_guide") return { host: "gitcafe", page: "https://cafe.example/new-app", keyCommands: ["make-key", "print-key"], values: [{ label: "App: Name", value: "fleetd on devbox" }, { label: "Keys: Key ID", value: "fleetd-1" }], needs: ["appId", "keyId", "slug", "key"], scopes: [] };
    if (tool === "sign_ins_get") return { returnPage: true, returnPageUrl: "https://return.example/oauth/return" };
    if (tool === "mcp_servers_get") return { global: [], project: [], projects: [] };
    return undefined;
  };
  const hub: HubApi = {
    call: (tool, input) => {
      calls.push({ tool, input });
      if (no[tool] !== undefined) return Promise.resolve({ ok: false, error: { code: "invalid", message: no[tool] } });
      const output = reply(tool);
      return Promise.resolve((output === undefined ? { ok: false, error: { code: "unknown_tool", message: "no" } } : { ok: true, output }) as never);
    },
    subscribe: (l) => ((listener = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  layer = createDataLayer(hub);
  await act(async () => {
    root.render(
      <UiProvider>
        <DataProvider layer={layer}>{view}</DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  const project = { machineId: "devbox", projectId: "shop", title: "Shop", repos: [{ name: "shop", repoKey: "git.cafe/acme/shop", isDefault: true }] };
  await act(async () => {
    listener({ t: "state", state: { phase: "live", hub: hubName, protocol: 1 } });
    listener({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects: [project], chats: [] } } as never);
    await new Promise((r) => setTimeout(r, 0));
  });
  for (let i = 0; i < 4; i += 1) await settle();
};

const text = () => document.body.textContent;
const card = (id: string) => document.querySelector<HTMLElement>(`[data-git-host='${id}']`);
const button = (name: string, within: ParentNode = document) => {
  const found = [...within.querySelectorAll<HTMLButtonElement>("button")].filter((b) => b.textContent.trim() === name || b.getAttribute("aria-label") === name).at(-1);
  if (found === undefined) throw new Error(`no button ${name}`);
  return found;
};
const click = async (el: HTMLElement) => {
  await act(async () => {
    el.click();
    await Promise.resolve();
  });
  for (let i = 0; i < 4; i += 1) await settle();
};
const field = (label: string) => {
  const found = [...document.querySelectorAll("label")].find((l) => l.textContent.trim() === label);
  const el = found && document.getElementById(found.htmlFor);
  if (!el) throw new Error(`no field ${label}`);
  return el as HTMLInputElement | HTMLTextAreaElement;
};
const type = async (label: string, value: string) => {
  const el = field(label);
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")?.set?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
};

it("shows no card on fleetd cloud, nor for a workspace from before these calls", async () => {
  leftOut = ["hub_update"];
  await render();
  expect([card("gitcafe"), card("origin")]).toEqual([null, null]);
  leftOut = undefined;
  no.host_app_get = "unknown tool";
  await render();
  expect([card("gitcafe"), card("origin")]).toEqual([null, null]);
});

it("seals the key in main, says a no beside the form, and goes on at the install", async () => {
  await render();
  expect(card("gitcafe")?.dataset.state).toBe("absent");
  await click(button("Connect GitCafe"));
  expect(text()).toContain("make-key");
  await click(button("Open GitCafe"));
  expect(opened).toEqual(["https://cafe.example/new-app"]);
  expect(field("Key ID").value).toBe("fleetd-1");
  await type("App ID", "app_1");
  await type("Slug", "fleetd");
  await type("Private key", "nope");
  await click(button("Save"));
  expect(text()).toContain("That isn't a private key file.");
  // What was typed stays.
  expect(field("App ID").value).toBe("app_1");
  await type("Private key", PEM);
  await click(button("Save"));
  expect(sealed.at(-1)).toMatchObject({ host: "gitcafe", appId: "app_1", keyId: "fleetd-1", slug: "fleetd", key: PEM });
  expect(JSON.stringify(calls)).not.toContain("PRIVATE KEY");
  expect(text()).toContain("Saved, and the key fleetd-1 is sealed.");
  expect(document.querySelector("textarea")).toBeNull();
});

it("opens a guide left half-way at the step that is left, and says what to do about each no", async () => {
  apps = [setup];
  await render();
  expect(card("gitcafe")?.textContent).toContain("Not finished: install the app on GitCafe.");
  await click(button("GitCafe", card("gitcafe") ?? document));
  no.host_app_install = "GitCafe shows installation inst_other to no key of this app, so it isn't this app's.";
  await type("Installation ID", "inst_other");
  await click(button("Connect"));
  expect(text()).toContain("so it isn't this app's.");
  no.host_app_install = "GitCafe didn't answer (HTTP 503).";
  await click(button("Connect"));
  expect(text()).toContain("GitCafe didn't answer (HTTP 503). What you saved is kept: try again in a few minutes.");
  delete no.host_app_install;
  answers.host_app_install = () => ((apps = [app()]), { app: apps[0] });
  await type("Installation ID", "https://return.example/x?installation_id=inst_1&state=s");
  await click(button("Connect"));
  expect(calls.filter((c) => c.tool === "host_app_install").at(-1)?.input).toEqual({ host: "gitcafe", installationId: "inst_1" });
  // The guide stays for its Test, though the app is connected.
  expect(text()).toContain("Installed on acme.");
  await click(button("Done"));
  expect(text()).toContain("fleetd reaches 1 repo");
  expect(text()).toContain("acme/site: This repo lives on GitHub. Add it from there.");
});

it("names the rules that hold every pull request apart from advice", async () => {
  apps = [app()];
  answers.host_app_rules = () => ({ repo: "git.cafe/acme/shop", branch: "main", trainRule: "missing", blocking: [{ ruleset: "main", rule: "lastPush", said: "Switch off Last push in the ruleset main." }], said: "Switch off Last push in the ruleset main. Require the check fleetd/train." });
  await render();
  await click(button("GitCafe", card("gitcafe") ?? document));
  expect(text()).toContain("Switch off Last push in the ruleset main.");
  expect(text()).toContain("Advice: Require the check fleetd/train.");
  expect(text()).toContain("People can still merge on GitCafe's own page");
});

it("says what a disconnect stops, then stays until the hub says the app is gone", async () => {
  apps = [app()];
  answers.pr_list = () => ({ prs: [{ repo: "git.cafe/acme/shop", number: 7, state: "open" }] });
  const line = "Uninstall fleetd on GitCafe to finish.";
  answers.host_app_disconnect = () => ((apps = [leaving(line)]), { app: apps[0], done: false, machinesHolding: [], said: `${line} GitCafe refused the app's key.`, uninstallUrl: UNINSTALL });
  await render();
  await click(button("GitCafe", card("gitcafe") ?? document));
  await click(button("Disconnect"));
  expect(document.querySelector("[aria-label='What stops']")?.textContent).toBe("Shopacme/shop · 1 pull request waiting");
  expect(calls.some((c) => c.tool === "host_app_disconnect")).toBe(false);
  await click(button("Disconnect"));
  // The answer's own why, which host_app_get doesn't repeat.
  expect(text()).toContain(`${line} GitCafe refused the app's key.`);
  await click(button("Uninstall on GitCafe"));
  expect(opened).toEqual([UNINSTALL]);
  answers.host_app_disconnect = () => ((apps = []), { done: true, machinesHolding: [], said: "This workspace has forgotten its GitCafe app.", uninstallUrl: UNINSTALL });
  await click(button("Check again"));
  expect(text()).toContain("This workspace has forgotten its GitCafe app.");
  expect(card("gitcafe")?.dataset.state).toBe("absent");
  await click(button("Look on GitCafe"));
  expect(opened.at(-1)).toBe(UNINSTALL);
});

it("shows everyone the state in the Connections sheet, with nothing to press for a member", async () => {
  apps = [app({ missing: ["repo:contents:write"] }), ORIGIN];
  answers.hub_info = () => ({ version: "1", protocol: 1, busy: [], admin: false, me: { personId: "p1", name: "Sam", role: "member" } });
  await render(<ConnectionsSheet onClose={() => undefined} />);
  const row = (id: string) => document.querySelector<HTMLElement>(`[data-git-host='${id}']`);
  expect(row("gitcafe")?.querySelector("[role='status']")?.textContent).toContain("GitCafe didn't give fleetd");
  expect(row("origin")?.querySelector("[role='status']")).toBeNull();
  expect(row("gitcafe")?.querySelector("button")).toBeNull();
});

it("takes an admin from what a host needs to its card in Settings", async () => {
  apps = [app({ missing: ["repo:contents:write"] }), ORIGIN];
  let closed = 0;
  await render(<ConnectionsSheet onClose={() => (closed += 1)} />);
  const row = (id: string) => document.querySelector<HTMLElement>(`[data-git-host='${id}']`);
  expect(row("origin")?.querySelector("button")).toBeNull();
  await click(button("Fix", row("gitcafe") ?? document));
  expect(closed).toBe(1);
  expect(window.location.hash).toBe("#/settings/hub/github");
  // Settings, as it opens: the host's card has the focus, and opens its page.
  await render();
  expect(card("gitcafe")?.contains(document.activeElement)).toBe(true);
  window.location.hash = "";
});

const originGuide = (redirect: unknown) => ({ host: "origin", page: "https://origin.example/apps", keyCommands: ["make-key"], values: [], needs: redirect === undefined ? ["appId", "key"] : ["appId", "redirect", "key"], scopes: [] });
const askedFor = () => (calls.filter((c) => c.tool === "host_app_guide").at(-1)?.input as { redirect?: string } | undefined)?.redirect;

it("holds Origin's setup until it can send the browser back, and offers what makes that work", async () => {
  let https: string | undefined;
  answers.sign_ins_get = () => ({ returnPage: true, returnPageUrl: "https://return.example/oauth/return", ...(https === undefined ? {} : { https }) });
  answers.https_address_add = () => ((https = "https://devbox.tail1234.ts.net"), { returnPage: true, returnPageUrl: "https://return.example/oauth/return", https });
  answers.host_app_guide = () => originGuide(askedFor());
  await render(<GitHosts />, "http://fleetd.example.com:4790");
  await click(button("Connect Origin"));
  // The return page is on: it can't forward to a public name over plain http.
  expect(text()).not.toContain("the sign-in return page is off");
  await type("App ID", "app_2");
  await type("Private key", PEM);
  expect(button("Save").disabled).toBe(true);
  await click(button("Give the workspace an https address"));
  expect(askedFor()).toBe("https://devbox.tail1234.ts.net/oauth/callback");
  await type("App ID", "app_2");
  await type("Private key", PEM);
  await click(button("Save"));
  expect(sealed.at(-1)).toMatchObject({ host: "origin", redirect: "https://devbox.tail1234.ts.net/oauth/callback" });
});

it("comes back to the address the app was registered with, though this app reaches the workspace by another now", async () => {
  await render();
  await click(button("Connect GitCafe"));
  await type("App ID", "app_1");
  await type("Slug", "fleetd");
  await type("Private key", PEM);
  await click(button("Save"));
  const { redirect } = sealed.at(-1) as { redirect?: string };
  expect(redirect).toMatch(/^https:\/\/return\.example\/oauth\/return\/./u);
  apps = [{ ...setup, ...(redirect === undefined ? {} : { redirect }) }];
  await render(<GitHosts key="again" />, "100.64.0.5:4790");
  await click(button("GitCafe", card("gitcafe") ?? document));
  await click(button("Install on GitCafe"));
  const state = new URL(opened.at(-1) ?? "").searchParams.get("state") ?? "";
  expect(atob(state.split(".")[1] ?? "")).toBe("http://devbox:4795");
});

it("reads the connections again when New bot opens, and makes no bot for a mirror", async () => {
  answers.project_discover = () => ({ machines: [{ machineId: "devbox", online: true, repos: [], projectsRoot: "/w" }], best: "devbox", github: { owners: [], repos: [] } });
  const listed = () => text().includes("acme/shop");
  openAddProject();
  setAdding("");
  await render(<AddProjectScreen key="1" />);
  expect(listed()).toBe(false);
  // Another admin connects GitCafe, then disconnects it: neither sends an event.
  const show = (key: string) => act(async () => (root.render(<UiProvider><DataProvider layer={layer}>{key === "" ? null : <AddProjectScreen key={key} />}</DataProvider></UiProvider>), Promise.resolve()));
  const reopen = async (key: string) => {
    await show("");
    await show(key);
    for (let i = 0; i < 6; i += 1) await settle();
  };
  apps = [app()];
  await reopen("2");
  expect(listed()).toBe(true);
  await act(async () => (setAdding("https://git.cafe/Acme/site"), Promise.resolve()));
  await click(button("Create"));
  expect(document.querySelector("[role='alert']")?.textContent).toContain("acme/site on GitCafe: This repo lives on GitHub.");
  expect(calls.some((c) => c.tool === "project_add")).toBe(false);
  await act(async () => (setAdding(""), Promise.resolve()));
  apps = [];
  await reopen("3");
  expect(listed()).toBe(false);
});
