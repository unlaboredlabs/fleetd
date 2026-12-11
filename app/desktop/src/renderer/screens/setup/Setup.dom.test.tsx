// @vitest-environment happy-dom
// The setup screens on the hub's own answers (fixtures/setup/steps.json, written from hub/setup's catalog): only an
// admin sees them, Test goes to the hub and the step updates in place, each step opens where its result is
// saved, the empty home is the welcome while a required step is left, the first run walks every step left to its end,
// and the Claude and GitHub steps hold the very controls of their own pages in Settings (AI's Claude row, GitHub)
// over the step's guide, with no second form.
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fixtures from "../../../../fixtures/setup/steps.json" with { type: "json" };
import type { GithubApp } from "../../../shared/contracts";
import type { CallOutcome, HubFrame } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { SetupScreen } from "./SetupScreen";
import type { SetupStep } from "./steps";
import { resetServes } from "../admin/role";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

type Reads = Readonly<Record<string, Partial<SetupStep>>>;
type Scenario = { requiredLeft: number; list: Reads; tests: Reads };
const scenarios = fixtures.scenarios as unknown as Readonly<Record<string, Scenario>>;
const guides = fixtures.guides as unknown as ReadonlyArray<SetupStep>;
const step = (id: string, read: Partial<SetupStep> | undefined): SetupStep => ({ ...(guides.find((g) => g.id === id) as SetupStep), ...read });

/** The hub's GitHub App once made, installed nowhere; and as its Test leaves it, on the hub. */
const made: GithubApp = {
  appId: 4242,
  slug: "fleetd-on-devbox",
  name: "fleetd on devbox",
  clientId: "Iv23liTEST",
  owner: "acme",
  htmlUrl: "https://github.com/apps/fleetd-on-devbox",
  settingsUrl: "https://github.com/organizations/acme/settings/apps/fleetd-on-devbox",
  createdAt: "2026-10-18T10:00:00.000Z",
};
const installed: GithubApp = {
  ...made,
  installations: [{ installationId: 7, account: "acme", allRepositories: false, repositoryCount: 2, repositories: ["acme/web", "acme/api"] }],
  lastTest: { at: "2026-10-19T08:30:00.000Z", ok: true, said: '"fleetd on devbox" is installed on acme (2 repositories), and its tokens work.' },
};

let host: HTMLDivElement;
let root: Root;
let calls: Array<{ tool: string; input: unknown }>;
let admin: boolean;
/** hub_info's `leftOut`, as fleetd cloud answers it; undefined, as a self-run hub leaves it out. */
let leftOut: string[] | undefined;
let scenario: Scenario;
/** The hub's GitHub App; none unless a test makes one. Its GitHub step reads done once the App's test passed. */
let app: GithubApp | undefined;

beforeEach(() => {
  resetServes();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  calls = [];
  admin = true;
  leftOut = undefined;
  scenario = scenarios["setup-github"] as Scenario;
  app = undefined;
  vi.stubGlobal("fleetd", {
    platform: "linux",
    openExternal: () => Promise.resolve({ ok: true }),
    github: {
      createApp: (): Promise<CallOutcome> => {
        app = made;
        return Promise.resolve({ ok: true, output: { app: made } });
      },
      cancel: () => Promise.resolve(),
    },
  });
  window.location.hash = "#/setup";
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const answer = (tool: string, input: unknown): CallOutcome => {
  const asked = input as { step?: string };
  switch (tool) {
    case "hub_info":
      return { ok: true, output: { version: "0.9.0", protocol: 1, busy: [], admin, ...(leftOut === undefined ? {} : { leftOut }) } };
    case "setup_list": {
      const reads: Reads = app?.lastTest?.ok === true ? { ...scenario.list, github: scenario.tests.github ?? {} } : scenario.list;
      return { ok: true, output: { steps: guides.map((g) => step(g.id, reads[g.id])), requiredLeft: scenario.requiredLeft } };
    }
    case "setup_test":
      // GitHub's Test runs the App's own, as the hub does.
      if (asked.step === "github" && app !== undefined) app = installed;
      return { ok: true, output: { step: step(asked.step ?? "", scenario.tests[asked.step ?? ""]) } };
    // The hub's own accounts, whose controls their steps hold: a key sealed on devbox, and no GitHub App.
    case "claude_accounts_get":
      return {
        ok: true,
        output: {
          hubApi: { sealedOn: [{ machineId: "devbox", fingerprint: "ab12cd34" }], updatedAt: "2026-10-19T08:00:00.000Z" },
          settings: { membersUseHubApi: true },
          leadsRunOn: { kind: "account", account: { kind: "hub" } },
          people: [],
        },
      };
    case "claude_account_test":
      return { ok: true, output: { test: { at: "2026-10-19T08:30:00.000Z", machineId: "devbox", ok: true } } };
    case "usage_status":
      return { ok: true, output: { machines: [] } };
    case "people_list":
      return { ok: true, output: { people: [], devices: [], invites: [] } };
    case "github_app_get":
      return { ok: true, output: { ...(app === undefined ? {} : { app }), permissions: [], authorizeUrl: "https://github.com/login/oauth/authorize", people: [] } };
    case "github_app_test":
      app = installed;
      return { ok: true, output: { app } };
    case "github_app_remove":
      app = undefined;
      return { ok: true, output: { settingsUrl: made.settingsUrl } };
    default:
      return { ok: true, output: {} };
  }
};

const render = async (node: ReactNode) => {
  // A fresh root each time, so nothing a render kept carries into the next.
  act(() => root.unmount());
  root = createRoot(host);
  let listener: (frame: HubFrame) => void = () => undefined;
  const hub: HubApi = {
    call: (tool, input) => {
      calls.push({ tool, input });
      return Promise.resolve(answer(tool, input));
    },
    subscribe: (l) => ((listener = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  const layer = createDataLayer(hub);
  await act(async () => {
    root.render(
      <UiProvider>
        <DataProvider layer={layer}>{node}</DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    listener({ t: "state", state: { phase: "live", hub: "devbox:4790", protocol: 1 } });
    listener({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects: [] } });
    await new Promise((r) => setTimeout(r, 0));
  });
  await settle();
  await settle();
};

const settle = () => act(async () => new Promise((r) => setTimeout(r, 0)));

const text = () => document.body.textContent;
const rail = () => [...document.querySelectorAll<HTMLButtonElement>("nav[aria-label='Setup steps'] [data-step]")].map((b) => b.dataset.step);
const press = async (label: string, within = "body") => {
  const button = [...document.querySelectorAll<HTMLButtonElement>(`${within} button`)].find((b) => b.textContent.trim() === label);
  if (button === undefined) throw new Error(`no button ${label}`);
  act(() => button.click());
  await settle();
};

describe("setup", () => {
  it("walks three steps, a model, GitHub and a repo, with the rest folded under More and one count", async () => {
    // A walk of the first run found seven steps, "1 of 7 done. 1 required" beside Settings' "1 left", and commands for
    // a machine already added.
    scenario = scenarios["setup-fresh"] as Scenario;
    await render(<SetupScreen view={null} />);
    expect(rail()).toEqual(["claude", "github", "repo"]);
    expect(text()).toContain("1 step left before agents can run.");
    expect(text()).not.toContain("of 7");
    // The model step: Settings › AI's rows and nothing else, no guide, commands or second Test.
    const pane = () => document.querySelector("article[data-step]")?.textContent ?? "";
    expect(document.querySelector("article")?.getAttribute("data-step")).toBe("claude");
    expect(pane()).toContain("Step 1 of 3");
    expect(pane()).not.toContain("claude auth login");
    expect(pane()).not.toContain("Save it in fleetd");
    await press("More");
    expect(rail()).toEqual(["claude", "github", "repo", "address", "machines", "onepassword", "people", "mac"]);
  });

  it("opens a step under More unfolded, and one its page in the app does as that page, without commands", async () => {
    scenario = scenarios["setup-github"] as Scenario;
    await render(<SetupScreen view="people" />);
    expect(text()).toContain("Agents can run.");
    expect(rail()).toContain("people");
    expect(document.querySelector("article")?.textContent).not.toContain("fleetd invite");
    expect(text()).toContain("Open Workspace › People");
  });

  it("picks a repo last, done once the workspace has a bot", async () => {
    scenario = scenarios["setup-done"] as Scenario;
    await render(<SetupScreen view="repo" />);
    expect(document.querySelector("article")?.getAttribute("data-step")).toBe("repo");
    expect(text()).toContain("Step 3 of 3");
    await press("Pick a repo", "article");
    expect(window.location.hash).toBe("#/projects/add");
  });

  it("is for admins only", async () => {
    admin = false;
    await render(<SetupScreen view={null} />);
    expect(document.querySelector("[data-screen='setup.denied']")).not.toBeNull();
    expect(calls.some((c) => c.tool === "setup_test")).toBe(false);
  });
});
