// @vitest-environment happy-dom
// Connect GitHub where a bot asks for it: the button on its card is the whole trip and comes back to the chat it left,
// someone who may not connect it sees who can and no button, and the Connections window lists GitHub as it is.
import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import type { GithubAppGetOutput } from "../../../shared/contracts";
import { project } from "../../src/data/fixtures.test-util";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider, HubScope } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { toast } from "../../ui/primitives/Toast";
import { BubbleActionsContext } from "../chat/actions";
import { Ask } from "../chat/blocks/Ask";
import "../chat/blocks/ConnectAction"; // in hand, so the card doesn't wait on its chunk
import { ConnectionsSheet } from "../connections/ConnectionsSheet";
import { button, click, domRoot, fakeHub, settle } from "../dom.test-util";
import { resetReturn } from "../start/kept";
import { tellGithubReturn } from "./stray";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const AT = "2026-12-20T10:00:00.000Z";
const ok = { ok: true as const };
vi.mock("../../ui/primitives/Toast", async (real) => ({ ...(await real<object>()), toast: vi.fn() }));
const shell = vi.hoisted(() => {
  const trips = { web: vi.fn(), install: vi.fn(), connect: vi.fn(), create: vi.fn(), open: vi.fn(), cancel: vi.fn() };
  const fleetd = {
    platform: "linux",
    shell: "desktop",
    app: { metrics: () => undefined },
    openExternal: trips.open,
    cloud: { connectGithub: trips.web, installGithub: trips.install },
    github: { connect: trips.connect, createApp: trips.create, cancel: trips.cancel },
  };
  (globalThis as { fleetd?: unknown }).fleetd = fleetd;
  return { trips, fleetd };
});

const APP = { appId: 1, slug: "fleetd-acme", name: "fleetd on acme", htmlUrl: "https://github.com/apps/fleetd-acme", owner: "acme", createdAt: AT };
const ON_ACME = { ...APP, installations: [{ installationId: 7, account: "acme", allRepositories: false, repositoryCount: 1, repositories: ["acme/api"] }] };
const ME = { login: "sam", connectedAt: AT };

let github: object;
let admin: boolean;
let calls: string[];
const root = domRoot();
beforeEach(() => {
  [github, admin, calls] = [{ app: APP }, true, []];
  shell.fleetd.shell = "desktop";
  for (const trip of Object.values(shell.trips)) trip.mockReset().mockResolvedValue(ok);
  window.location.hash = "#/p/devbox/storefront";
});

const show = async (cloud: boolean, node: React.ReactNode) => {
  const { hub, push } = fakeHub((tool) => {
    calls.push(tool);
    const output =
      tool === "hub_info"
        ? { version: "1", protocol: 1, busy: [], admin, me: { personId: "p2", name: "Sam", role: admin ? "owner" : "member" } }
        : tool === "github_app_get"
          ? (github as GithubAppGetOutput)
          : tool === "people_list"
            ? { people: [{ personId: "p1", name: "Priya", role: "owner" }, { personId: "p2", name: "Sam", role: admin ? "owner" : "member" }], devices: [], invites: [] }
            : tool === "mcp_servers_get"
              ? { global: [], project: [], projects: [] }
              : undefined;
    return Promise.resolve(output === undefined ? { ok: false as const, error: { code: "not_found", message: `No tool ${tool}.` } } : { ok: true as const, output });
  });
  const layer = createDataLayer(hub);
  await root.render(
    <UiProvider>
      <DataProvider layer={layer}>
        <HubScope hub={{ id: layer.hub, label: "acme", layer, ...(cloud ? { cloud: true as const } : {}) }}>{node}</HubScope>
      </DataProvider>
    </UiProvider>,
  );
  await act(async () => {
    push({ t: "state", state: { phase: "live", hub: "devbox:4790", protocol: 1 } });
    push({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects: [], chats: [] } });
    await Promise.resolve();
  });
  await settle();
  await settle();
};
const card = (cloud: boolean) =>
  show(
    cloud,
    <BubbleActionsContext.Provider value={{ project, send: () => undefined, reply: () => undefined, show: () => undefined }}>
      <Ask ask={{ question: "To work on acme/web", connect: "github", repo: "acme/web" }} answer={undefined} replyTo={{ messageId: "m1", part: 0 }} />
    </BubbleActionsContext.Provider>,
  );
const buttons = (of: ParentNode = root.host) => [...of.querySelectorAll("button")].map((b) => b.textContent);

it("goes to GitHub from a cloud team's chat in the web app, and back to that chat", async () => {
  shell.fleetd.shell = "web";
  await card(true);
  expect(buttons()).toEqual(["Connect GitHub", "Dismiss"]);
  await click(button("Connect GitHub"));
  await settle();
  expect(shell.trips.web.mock.calls[0]?.[1]).toEqual({ back: `${window.location.pathname}#/p/devbox/storefront`, install: true });
  expect(buttons()).toEqual(["Opening GitHub…", "Dismiss"]);
});

it("connects the person, then opens the install page, from a cloud team's chat in the desktop app", async () => {
  await card(true);
  shell.trips.install.mockResolvedValue({ ok: false, failure: { code: "forbidden", message: "GitHub is away.", fix: "Try again" } });
  await click(button("Connect GitHub"));
  await settle();
  expect(shell.trips.connect).toHaveBeenCalledOnce();
  expect(shell.trips.install).toHaveBeenCalledOnce();
  expect(root.host.querySelector("[role=alert]")?.textContent).toBe("GitHub is away. Try again.");
});

it("makes a self-hosted workspace's App from the card, and says how it ended short", async () => {
  github = {};
  await card(false);
  shell.trips.create.mockResolvedValue({ ok: false, error: { code: "timeout", message: "GitHub didn't answer in time." } });
  await click(button("Connect GitHub"));
  await settle();
  expect(shell.trips.create.mock.calls[0]?.[1]).toEqual({ name: "fleetd on acme" });
  expect(root.host.querySelector("[role=alert]")?.textContent).toBe("GitHub didn't answer in time.");
  expect(buttons()).toEqual(["Connect GitHub", "Dismiss"]);
});

it("picks more repositories where GitHub is connected without that one, and reads them on the way back", async () => {
  github = { app: ON_ACME, me: ME };
  await card(false);
  expect(root.host.textContent).toContain("GitHub is connected, but not for acme/web.");
  await click(button("Choose repositories"));
  await settle();
  expect(shell.trips.open).toHaveBeenCalledWith("https://github.com/apps/fleetd-acme/installations/new");
  expect(calls).not.toContain("github_app_test");
  act(() => void window.dispatchEvent(new Event("focus")));
  await settle();
  expect(calls).toContain("github_app_test");
});

it("names who can connect it to a member, with no button for it", async () => {
  admin = false;
  await card(true);
  expect(root.host.textContent).toContain("Ask Priya to connect GitHub for acme/web.");
  expect(buttons()).toEqual(["Dismiss"]);
});

const sheet = (cloud: boolean) => show(cloud, <ConnectionsSheet onClose={() => undefined} />);
const row = () => document.querySelector<HTMLElement>("[data-github]");

it("lists where GitHub is connected in the Connections window, and opens its page there", async () => {
  github = { app: ON_ACME, me: ME };
  await sheet(true);
  expect(row()?.textContent).toBe("GitHubacme");
  await click(button("GitHub"));
  expect(document.querySelector("[data-screen='connections.github']")?.textContent).toContain("acme: acme/api");
});

it("offers GitHub first in a Connections window with nothing in it, and connects it from there", async () => {
  github = {};
  await sheet(false);
  const tile = document.querySelector<HTMLButtonElement>("[aria-label='Connect GitHub']");
  expect(document.querySelector("[data-act='add']")).toBe(tile);
  await click(tile as HTMLButtonElement);
  await click(button("Connect GitHub"));
  expect(shell.trips.create).toHaveBeenCalledOnce();
});

it("tells a member in the Connections window that GitHub isn't connected, and who to ask", async () => {
  admin = false;
  await sheet(true);
  expect(row()?.textContent).toBe("GitHubNot connected: ask Priya.");
  expect(row()?.querySelector("button")).toBeNull();
});

it("tells a trip that came back to a chat how it ended short, and a finished one nothing", () => {
  const back = (query: string, hash: string) => {
    window.history.replaceState(null, "", `/${query}${hash}`);
    resetReturn();
    vi.mocked(toast).mockClear();
    tellGithubReturn();
    return vi.mocked(toast).mock.calls[0]?.[0].description ?? null;
  };
  expect(back("?github=failed&why=GitHub%20said%20no.", "#/p/devbox/storefront")).toBe("GitHub said no.");
  expect(window.location.search).toBe("");
  expect(back("?github=requested", "#/p/devbox/storefront")).toContain("must approve fleetd on GitHub");
  expect(back("?github=installed", "#/p/devbox/storefront")).toBeNull();
  expect(back("?github=failed&why=No.", "#/settings/hub/github")).toBeNull();
});
