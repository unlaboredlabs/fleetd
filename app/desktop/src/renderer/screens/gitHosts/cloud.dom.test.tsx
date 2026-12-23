// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { InstallHostOutcome } from "../../../shared/cloud";
import type { HostApp } from "../../../shared/contracts";
import type { HubFrame } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider, resetLeftOut } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { HubPage } from "../admin/HubPages";
import { GitHosts } from "./GitHosts";
import { useHostRepos } from "./useHostApps";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const cafe: HostApp = { host: "gitcafe", name: "GitCafe", appId: "cafe", state: "setup", createdAt: new Date(0).toISOString() };
const origin: HostApp = { ...cafe, host: "origin", name: "Origin", appId: "origin" };
const connected: HostApp = { ...cafe, state: "connected", account: "Acme" };
const installHost = vi.fn<() => Promise<InstallHostOutcome>>();
let root: Root;
let el: HTMLDivElement;
let apps: HostApp[] | undefined;
let calls: string[];

beforeEach(() => {
  resetLeftOut();
  apps = [cafe, origin];
  calls = [];
  installHost.mockReset().mockResolvedValue({ ok: true });
  vi.stubGlobal("fleetd", { platform: "linux", shell: "web", cloud: { installHost } });
  el = document.createElement("div");
  document.body.appendChild(el);
  root = createRoot(el);
});
afterEach(() => {
  act(() => root.unmount());
  el.remove();
  vi.unstubAllGlobals();
  expect(calls).not.toContain("host_app_repos");
  expect(calls).not.toContain("host_app_guide");
});

// New bot and Add a repo also read the connected hosts.
function RepoReader() {
  useHostRepos();
  return null;
}

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
async function render(query = "", member = false, leftOut = ["hub_update"]) {
  window.history.replaceState({}, "", `/${query}#/settings/hub/github`);
  let listener: (frame: HubFrame) => void = () => undefined;
  const hub: HubApi = {
    call: (tool) => {
      calls.push(tool);
      const output = tool === "hub_info" ? { leftOut, admin: !member, me: { role: member ? "member" : "admin" } } : tool === "host_app_get" && apps !== undefined ? { apps } : undefined;
      return Promise.resolve((output === undefined ? { ok: false, error: { code: "not_found", message: "No such tool." } } : { ok: true, output }) as never);
    },
    subscribe: (l) => ((listener = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  const layer = createDataLayer(hub, Date.now, "acme");
  act(() => {
    root.render(
      <UiProvider>
        <DataProvider layer={layer}>
          {member ? (
            <HubPage tab="hub.github" route={{ tab: "hub.github", for: null, prompt: null }} />
          ) : (
            <>
              <GitHosts />
              <RepoReader />
            </>
          )}
        </DataProvider>
      </UiProvider>,
    );
  });
  act(() => {
    listener({ t: "state", state: { phase: "live", hub: "https://acme.example", protocol: 1 } });
    listener({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects: [], chats: [] } } as never);
  });
  await settle();
  // host_app_get starts only after hub_info renders. Two timer ticks don't guarantee both reads have painted.
  const expected = member || leftOut.includes("host_app_get") ? 0 : (apps?.length ?? 0);
  await vi.waitFor(async () => {
    await settle();
    expect(el.querySelectorAll("[data-git-host]")).toHaveLength(expected);
  });
}

const card = (host: string) => el.querySelector(`[data-git-host="${host}"]`);
const click = async (host: string) => {
  const button = card(host)?.querySelector("button");
  if (!button) throw new Error(`No button for ${host}`);
  act(() => button.click());
  await settle();
};

it("shows only the registered host, connects in one click and reads the installation again on focus", async () => {
  apps = [cafe];
  await render();
  expect(card("origin")).toBeNull();
  expect(el.querySelectorAll("button")).toHaveLength(1);
  expect(el.textContent).toContain("Connect GitCafe");
  await click("gitcafe");
  expect(installHost).toHaveBeenCalledWith("acme", "gitcafe");
  expect(el.textContent).not.toContain("Connected to");
  calls = [];
  apps = [connected];
  // React Query schedules the notification after the refetch resolves. A real zero-delay timer can beat it.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(0);
    });
  } finally {
    vi.useRealTimers();
  }
  expect(calls).toContain("host_app_get");
  expect(el.textContent).toContain("Connected to Acme.");
  await click("gitcafe");
  expect(el.textContent).toContain("Disconnect GitCafe");
  expect(el.textContent).not.toMatch(/guide|key|installation id/iu);
  expect(calls).not.toContain("host_app_rules");
});

it("shows the team's refusal and how to retry at Connect", async () => {
  installHost.mockResolvedValue({ ok: false, failure: { code: "failed", message: "Origin didn't answer.", fix: "Try again later." } });
  await render();
  await click("origin");
  expect(el.querySelector('[role="alert"]')?.textContent).toBe("Origin didn't answer. Try again later.");
  expect(card("origin")?.querySelector("button")?.disabled).toBe(false);
});

it("returns to the installed account and removes only the install query", async () => {
  apps = [connected];
  await render("?keep=yes&gitcafe=installed");
  expect(el.textContent).toContain("Connected to Acme.");
  expect(window.location.search + window.location.hash).toBe("?keep=yes#/settings/hub/github");
});

it("shows the failed return on its own host, cleans the address and clears the error on retry", async () => {
  await render("?origin=failed&why=The+install+expired.");
  expect(card("origin")?.textContent).toContain("The install expired.");
  expect(card("gitcafe")?.textContent).not.toContain("expired");
  expect(window.location.search).toBe("");
  await click("origin");
  expect(installHost).toHaveBeenCalledWith("acme", "origin");
  expect(el.textContent).not.toContain("expired");
});

it("never treats the return address as proof of installation", async () => {
  await render("?origin=installed");
  expect(card("origin")?.textContent).toContain("Connect Origin");
  expect(el.textContent).not.toContain("Connected to");
});

it("keeps a member following the Connections link out of setup", async () => {
  await render("", true);
  expect(el.textContent).toContain("owners and admins");
  expect(el.querySelector("button")).toBeNull();
  expect(calls).not.toContain("host_app_get");
});

it("shows nothing on a cloud that leaves out host_app_get", async () => {
  await render("", false, ["hub_update", "host_app_get"]);
  expect(calls).not.toContain("host_app_get");
  expect(el.textContent).toBe("");
});

it("shows nothing when the cloud doesn't know the call", async () => {
  apps = undefined;
  await render();
  expect(calls).toContain("host_app_get");
  expect(el.textContent).toBe("");
});

it("shows nothing on a cloud without registered apps", async () => {
  apps = [];
  await render();
  expect(el.textContent).toBe("");
});
