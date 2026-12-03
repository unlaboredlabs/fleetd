// @vitest-environment happy-dom
// Get started from the workspace's own state, on a fleetd cloud team and on a self-hosted workspace: where a fresh
// team lands, each step as the hub's state moves it on (GitHub in one trip and a repository; a model, Claude or
// Antigravity side by side, each way in tested before it ticks; Start with who merges, the plans and the business
// checkout), GitHub's way back, a teammate's page, and the bot made on the model picked, with its intro.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Machine, ProjectSummary, TailnetState } from "../../../shared/contracts";
import type { ClaudeAccountRequest } from "../../../shared/ipc";
import type { HubFrame } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { HubScope } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { resetServes } from "../admin/role";
import { FirstRun } from "../setup/FirstRun";
import { forgetSkips, readKept, resetReturn, takeGithubReturn } from "./kept";
import { StartScreen } from "./StartScreen";
import { STARTING_NOTE } from "./model";
import { BILLING_SAMPLES } from "../../../shared/billing.samples";
import type { BillingState } from "../../../shared/billing";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let send: (frame: HubFrame) => void = () => undefined;
let calls: Array<{ tool: string; input: unknown }> = [];
/** While set, machine_join answers only once it resolves (a line still being made). */
let joinHeld: Promise<void> | null = null;
/** What the app sealed for the hub's key, and whether the hub has one since. */
let sealed: ClaudeAccountRequest[] = [];
let hubKey = false;
/** The hub's key's last Test once claude_account_test ran, and whether Claude takes the key (S1). */
let keyTest: { at: string; machineId: string; ok: boolean; error?: string } | undefined;
let keyWorks = true;
/** What the team's leads run on, as claude_accounts_get says: the hub's key once it is saved. */
let leadsRunOn: { kind: "machine_login" } | { kind: "account"; account: { kind: "person"; personId: string } } = { kind: "machine_login" };
/** The team's billing as GET /billing/v1 answers: before the switch to fleetd's computers unless a test says. */
let billing: BillingState = BILLING_SAMPLES.off;

const machine = (over: Partial<Machine> = {}): Machine => ({
  machineId: "devbox",
  name: "devbox",
  status: "online",
  lastSeenAt: "2026-11-18T00:00:00Z",
  nodeVersion: "1.0.0",
  ...over,
});
const bot = (projectId: string, title: string): ProjectSummary =>
  ({
    machineId: "devbox",
    projectId,
    title,
    lastActivityAt: "2026-11-16T10:00:00Z",
    workspaceRoot: `/home/sam/src/${projectId}`,
    threads: {},
  }) as unknown as ProjectSummary;

interface Team {
  readonly machines?: Machine[];
  readonly projects?: ProjectSummary[];
  readonly admin?: boolean;
  readonly me?: { login: string; lapsed?: boolean };
  readonly installations?: number;
  /** The team's hosted providers as sandbox_get answers: connected ones and their last check. */
  readonly sandbox?: { provider: string; connected: boolean; ok?: boolean }[];
  /** The hub's Tailscale device; absent, a hub that serves none. */
  tailnet?: TailnetState;
  /** A self-hosted workspace (false); absent, a fleetd cloud team. */
  readonly cloud?: boolean;
  /** Each computer antigravity_status lists, and the plan it is signed in on. */
  readonly google?: { machineId: string; signedIn?: string }[];
  /** The workspace's profiles, as profiles_list answers. */
  readonly profiles?: { id: number; name: string; model: string; default: boolean; lead?: boolean; note?: string; updatedAt?: string }[];
}

/** The profiles a workspace starts with: `high`, the default no person set, and `medium`, made together. */
const STARTING = [
  { id: 1, name: "high", model: "claude-opus-5-5", default: true, note: STARTING_NOTE },
  { id: 2, name: "medium", model: "claude-opus-5-5", default: false },
];

/** The workspace's Gemini key, once one was sealed, and whether Google takes it. */
let geminiSaved = false;
let geminiTest: { at: string; machineId: string; ok: boolean; error?: string } | undefined;
let geminiWorks = true;
/** Where Google's sign-in got to, by computer: signed in once the code ended it. */
let googleSigned = new Map<string, string>();

/** The answers of the model step's and Start's tools: undefined for the rest. */
const modelAnswer = (team: Team, tool: string, input: Record<string, unknown>): unknown => {
  if (tool === "antigravity_status") {
    return {
      keyIn: [],
      machines: (team.google ?? []).map((m) => ({ machineId: m.machineId, checked: true, ...(googleSigned.has(m.machineId) || m.signedIn !== undefined ? { signedIn: googleSigned.get(m.machineId) ?? m.signedIn } : {}) })),
      ...(geminiSaved ? { teamKey: { sealedOn: [{ machineId: "devbox", fingerprint: "ab12cd34" }], updatedAt: "2026-11-18T00:00:00Z", ...(geminiTest === undefined ? {} : { lastTest: geminiTest }) } } : {}),
    };
  }
  if (tool === "gemini_key_test") {
    geminiTest = { at: "2026-11-18T00:00:01Z", machineId: "devbox", ok: geminiWorks, ...(geminiWorks ? {} : { error: "Google refused the key (HTTP 400): API key not valid." }) };
    return { test: geminiTest };
  }
  if (tool === "machine_antigravity_login") {
    const machineId = String(input.machineId);
    if (input.code === undefined) return { machineId, message: "sign in", loginUrl: "https://accounts.google.com/o/oauth2/auth?x=1" };
    googleSigned.set(machineId, "Google AI Pro");
    return { machineId, message: "signed in", signedIn: "Google AI Pro" };
  }
  if (tool === "claude_account_test" && input.account === "mine") {
    // Claude's sign-in on fleetd's computers saved the person's subscription: the leads run on it once it works.
    if (keyWorks) leadsRunOn = { kind: "account", account: { kind: "person", personId: "p_sam" } };
    return { test: { at: "2026-11-18T00:00:01Z", machineId: "hosted", ok: keyWorks, ...(keyWorks ? {} : { error: "Claude refused the sign-in." }) } };
  }
  if (tool === "profiles_list") {
    return {
      profiles: (team.profiles ?? STARTING).map((p) => ({ note: "", effort: "high", fast: false, lead: false, updatedAt: "2026-11-18T00:00:00Z", ...p })),
      models: [
        { id: "claude-opus-5-5", displayName: "Claude Opus 5.5", fast: true },
        { id: "gemini-4-neon", displayName: "Gemini 4 Neon (Antigravity)", fast: false },
      ],
      modelsFrom: "builtin",
      efforts: ["low", "medium", "high", "xhigh", "max"],
    };
  }
  if (tool === "profile_create" || tool === "profile_update") return { profile: { id: 9, ...input } };
  if (tool === "project_add") return { machineId: "devbox", projectId: "p1", path: "/home/sam/src/notes-api", created: true, inspect: { leadNeeds: "ready", notes: [] }, next: "" };
  return undefined;
};

const shell = {
  githubRepos: vi.fn(() =>
    Promise.resolve({
      ok: true as const,
      truncated: false,
      repos: [
        {
          owner: "sam-dev",
          name: "notes-api",
          fullName: "sam-dev/notes-api",
          private: true,
          pushedAt: "2026-11-18T09:00:00Z",
          cloneUrl: "https://github.com/sam-dev/notes-api.git",
        },
        {
          owner: "sam-dev",
          name: "website",
          fullName: "sam-dev/website",
          private: false,
          cloneUrl: "https://github.com/sam-dev/website.git",
        },
      ],
    }),
  ),
  connectGithub: vi.fn(() => Promise.resolve({ ok: true as const })),
  openExternal: vi.fn(() => Promise.resolve({ ok: true as const })),
  billing: vi.fn(() => Promise.resolve({ ok: true as const, billing })),
  billingOpen: vi.fn(() => Promise.resolve({ ok: true as const })),
  startLater: vi.fn(() => Promise.resolve()),
};

const render = async (team: Team, at: "start" | "first-run" = "start") => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  calls = [];
  const hub: HubApi = {
    call: (tool, input) => {
      calls.push({ tool, input });
      const answered = modelAnswer(team, tool, (input ?? {}) as Record<string, unknown>);
      if (answered !== undefined) return Promise.resolve({ ok: true, output: answered } as never);
      const output =
        tool === "hub_info"
          ? {
              version: "0.9.0",
              protocol: 1,
              busy: [],
              admin: team.admin ?? true,
              leftOut: ["setup_list", "setup_test"],
            }
          : tool === "machine_join"
            ? {
                hubUrl: "https://sam.fleetd.dev",
                code: "fje_x",
                expiresAt: "2099-01-01T00:00:00Z",
                line: "curl -fsSL https://fleetd.sh | sh -s -- --join https://sam.fleetd.dev --code 7QK4-M2XD",
              }
            : tool === "github_app_get"
              ? {
                  authorizeUrl: "https://github.com/login/oauth/authorize",
                  app: {
                    appId: 1,
                    clientId: "Iv1",
                    createdAt: "2026-11-12T00:00:00Z",
                    htmlUrl: "",
                    name: "fleetd-cloud",
                    owner: "unlaboredlabs",
                    settingsUrl: "",
                    slug: "fleetd-cloud",
                    installations: Array.from({ length: team.installations ?? 0 }, (_, i) => ({
                      account: "sam-dev",
                      allRepositories: true,
                      installationId: i + 1,
                      repositoryCount: 2,
                    })),
                  },
                  ...(team.me === undefined
                    ? {}
                    : {
                        me: {
                          connectedAt: "2026-11-18T00:00:00Z",
                          userId: 7,
                          ...team.me,
                        },
                      }),
                }
              : tool === "sandbox_get"
                ? {
                    boxPubKey: "AAAA",
                    placing: true,
                    providers: (team.sandbox ?? [{ provider: "boat", connected: false }]).map((p) => ({
                      provider: p.provider,
                      connected: p.connected,
                      limit: p.connected ? 5 : 0,
                      ...(p.ok === undefined ? {} : { check: { at: "2026-11-18T00:00:00Z", ok: p.ok } }),
                    })),
                  }
              : tool === "machine_claude_login"
                ? (input as { code?: string }).code === undefined
                  ? {
                      machineId: "devbox",
                      loginUrl: "https://claude.ai/oauth/authorize?x=1",
                      message: "sign in",
                    }
                  : {
                      machineId: "devbox",
                      loggedIn: true,
                      message: "logged in",
                    }
                : tool === "claude_accounts_get"
                  ? {
                      settings: { membersUseHubApi: true },
                      leadsRunOn: hubKey ? { kind: "account", account: { kind: "hub" } } : leadsRunOn,
                      people: [],
                      ...(hubKey ? { hubApi: { sealedOn: [], updatedAt: "2026-11-18T00:00:00Z", ...(keyTest === undefined ? {} : { lastTest: keyTest }) } } : {}),
                    }
                : tool === "claude_account_test"
                  ? {
                      test: (keyTest = {
                        at: "2026-11-18T00:00:01Z",
                        machineId: "hosted",
                        ok: keyWorks,
                        ...(keyWorks ? {} : { error: "Claude refused this key: it isn't a valid API key." }),
                      }),
                    }
                  : tool === "tailnet_connect"
                    ? (team.tailnet = { status: "login", loginUrl: "https://login.tailscale.com/a/standin" })
                    : tool === "tailnet_disconnect"
                      ? (team.tailnet = { status: "off" })
                    : tool === "tailnet_get"
                      ? team.tailnet
                      : {};
      if (output === undefined) return Promise.resolve({ ok: false, error: { code: "not_found", message: `${tool} isn't served` } } as never);
      if (tool === "machine_join" && joinHeld !== null) return joinHeld.then(() => ({ ok: true, output }) as never);
      return Promise.resolve({ ok: true, output } as never);
    },
    subscribe: (l) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  const layer = createDataLayer(hub);
  const stop = layer.start();
  await act(async () => {
    root.render(
      <UiProvider>
        <HubScope hub={{ id: "sam", label: "sam", layer, ...(team.cloud === false ? {} : { cloud: true as const }) }}>{at === "start" ? <StartScreen sample={null} /> : <FirstRun onAddProject={() => undefined} />}</HubScope>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    send({
      t: "state",
      state: { phase: "live", hub: "https://sam.fleetd.dev", protocol: 1 },
    });
    send({
      t: "snapshot",
      snapshot: {
        cursor: 1,
        attention: [],
        machines: team.machines ?? [],
        projects: team.projects ?? [],
      },
    });
    await new Promise((r) => setTimeout(r, 0));
  });
  // Billing answers first (fleetd's computers or not), then the providers, then the join line step 1 asks the hub for.
  for (let i = 0; i < 4; i++) await settle();
  return stop;
};

const settle = () => act(() => new Promise((r) => setTimeout(r, 0)));
const screen = () => host.querySelector("[data-screen]")?.getAttribute("data-screen");
/** Waits for the screen the hub's answers lead to: the Tailscale and Claude reads come after the page. */
const until = async (shown: string) => {
  for (let i = 0; i < 100 && screen() !== shown; i++) await act(() => new Promise((r) => setTimeout(r, 10)));
  expect(screen()).toBe(shown);
};
const button = (name: string) => [...host.querySelectorAll("button")].find((b) => b.textContent.trim() === name);
const click = async (name: string) => {
  const b = button(name);
  if (b === undefined) throw new Error(`no button ${name} in: ${host.textContent}`);
  await act(async () => {
    b.click();
    await Promise.resolve();
  });
  await settle();
};

beforeEach(() => {
  resetServes();
  resetReturn();
  forgetSkips();
  joinHeld = null;
  sealed = [];
  hubKey = false;
  keyTest = undefined;
  keyWorks = true;
  leadsRunOn = { kind: "machine_login" };
  billing = BILLING_SAMPLES.off;
  geminiSaved = false;
  geminiTest = undefined;
  geminiWorks = true;
  googleSigned = new Map();
  window.localStorage.clear();
  window.history.replaceState(null, "", "/");
  vi.stubGlobal("fleetd", {
    shell: "web",
    platform: "linux",
    cloud: shell,
    openExternal: shell.openExternal,
    system: { hostName: () => Promise.resolve("") },
    secret: {
      claudeAccount: (_hub: string, request: ClaudeAccountRequest) => {
        sealed.push(request);
        if (request.account === "gemini") {
          geminiSaved = true;
          geminiTest = undefined;
          return Promise.resolve({ ok: true, output: { geminiKey: { sealedOn: [], updatedAt: "2026-11-18T00:00:00Z" } } });
        }
        hubKey = true;
        keyTest = undefined;
        return Promise.resolve({ ok: true, output: { hubApi: { sealedOn: [], updatedAt: "2026-11-18T00:00:00Z" }, missingOn: [] } });
      },
    },
  });
  for (const f of Object.values(shell)) f.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("a fresh team's first run in the web app opens Get started, and Skip for now leaves it for the app once the team can run something", async () => {
  const stop = await render({}, "first-run");
  // With one team the hash names no hub (navigation.ts).
  expect(window.location.hash).toBe("#/start");
  stop();
  act(() => root.unmount());
  host.remove();
  window.history.replaceState(null, "", "/");
  window.localStorage.setItem("fleetd.start.sam", JSON.stringify({ later: true }));
  const again = await render({ machines: [machine()] }, "first-run");
  expect(window.location.hash).not.toContain("start");
  expect(host.textContent).toContain("Add a bot");
  again();
});

// W917: a workspace skipped once (in this browser, or with the person on another device) opened on the empty home on
// every load after, though nothing could run there.
it("a team with no computer and no plan opens on Get started however often it was skipped before; with a plan or a computer, home", async () => {
  billing = BILLING_SAMPLES.none;
  window.localStorage.setItem("fleetd.start.sam", JSON.stringify({ later: true }));
  let stop = await render({}, "first-run");
  expect(window.location.hash).toBe("#/start");
  expect(host.textContent).not.toContain("Add a bot");
  stop();
  for (const team of [{ billing: { ...BILLING_SAMPLES.plan, providedOn: true } }, { billing: BILLING_SAMPLES.none, machines: [machine()] }]) {
    act(() => root.unmount());
    host.remove();
    window.history.replaceState(null, "", "/");
    billing = team.billing;
    stop = await render({ machines: team.machines ?? [] }, "first-run");
    expect(window.location.hash).not.toContain("start");
    expect(host.textContent).toContain("Add a bot");
    stop();
  }
});

it("Skip for now on a team that can't run anything yet holds until the page loads again", async () => {
  billing = BILLING_SAMPLES.none;
  let stop = await render({});
  await click("Skip for now");
  expect(window.location.hash).not.toContain("start");
  stop();
  act(() => root.unmount());
  host.remove();
  stop = await render({}, "first-run");
  expect(window.location.hash).not.toContain("start");
  expect(host.textContent).toContain("Add a bot");
  stop();
  act(() => root.unmount());
  host.remove();
  forgetSkips();
  stop = await render({}, "first-run");
  expect(window.location.hash).toBe("#/start");
  stop();
});

it("a fresh team's first run opened at Settings (Stripe's way back to Billing) stays there, Get started behind it", async () => {
  window.history.replaceState(null, "", "/?billing=paid#/settings/hub/billing");
  const stop = await render({}, "first-run");
  expect(window.location.hash).toBe("#/settings/hub/billing");
  stop();
});





// S1: a made-up key ticked "API key" and opened GitHub; the first message then met Claude's refusal.


it("a line still being made when the computer joins makes no next one", async () => {
  let release: () => void = () => undefined;
  joinHeld = new Promise<void>((r) => (release = r));
  const stop = await render({});
  await act(async () => {
    send({ t: "snapshot", snapshot: { cursor: 2, attention: [], machines: [machine()], projects: [] } });
    await new Promise((r) => setTimeout(r, 0));
  });
  const timers = vi.spyOn(window, "setTimeout");
  await act(async () => {
    release();
    await new Promise((r) => setTimeout(r, 0));
  });
  expect(timers.mock.calls.filter(([, ms]) => (ms ?? 0) >= 5_000)).toHaveLength(0);
  expect(calls.filter((c) => c.tool === "machine_join")).toHaveLength(1);
  timers.mockRestore();
  stop();
});


it("GitHub's way back to another screen (Settings) is cleaned from the address, and never Get started's to show", () => {
  window.history.replaceState(null, "", "/?github=failed&why=no#/settings/github");
  expect(takeGithubReturn()).toBeNull();
  expect(window.location.search).toBe("");
  expect(window.location.hash).toBe("#/settings/github");
});


it("GitHub's way back: a failure says why on the step, and the address loses GitHub's words", async () => {
  window.history.replaceState(null, "", "/?github=failed&why=GitHub%20said%20no#/start?at=sam");
  const stop = await render({ machines: [machine()] });
  expect(host.querySelector("[role=alert]")?.textContent).toBe("GitHub said no");
  expect(window.location.search).toBe("");
  expect(window.location.hash).toBe("#/start?at=sam");
  stop();
});


it("a list the cloud cut short says so", async () => {
  shell.githubRepos.mockResolvedValueOnce({ ok: true, truncated: true, repos: [{ owner: "sam-dev", name: "notes-api", fullName: "sam-dev/notes-api", private: true, cloneUrl: "x" }] } as never);
  const stop = await render({ machines: [machine()], me: { login: "sam-dev" }, installations: 1 });
  expect(host.textContent).toContain("Only your most recently pushed repositories are listed");
  stop();
});

it("connected but the App reaches nothing: the line says so, and Choose repositories goes back to GitHub's install page", async () => {
  shell.githubRepos.mockResolvedValueOnce({
    ok: false,
    none: true,
    failure: { code: "not_found", message: "No installation." },
  } as never);
  const stop = await render({
    machines: [machine()],
    me: { login: "sam-dev" },
    installations: 1,
  });
  expect(host.textContent).toContain("reaches no repositories yet");
  await click("Choose repositories");
  expect(shell.connectGithub).toHaveBeenCalledWith("sam", {
    back: "/#/start?at=sam",
    install: true,
  });
  stop();
});

it("a teammate's page: the team's bots first, their own GitHub one row under them", async () => {
  const stop = await render({
    admin: false,
    machines: [machine()],
    projects: [bot("web", "website"), bot("bill", "billing")],
  });
  expect(host.querySelector("h1")?.textContent).toBe("Welcome to sam");
  const names = [...host.querySelectorAll("li button")].map((b) => b.textContent);
  expect(names[0]).toContain("billing");
  expect(names[1]).toContain("website");
  expect(button("Connect")).toBeDefined();
  expect(button("Skip for now")).toBeDefined();
  await act(async () => {
    [...host.querySelectorAll<HTMLButtonElement>("li button")][0]?.click();
    await Promise.resolve();
  });
  expect(window.location.hash).toContain("devbox");
  expect(window.location.hash).toContain("bill");
  stop();
});

it("Skip for now is kept in this browser and with the person, for their other devices", async () => {
  const stop = await render({});
  await click("Skip for now");
  expect(readKept("sam").later).toBe(true);
  expect(shell.startLater).toHaveBeenCalledWith("sam");
  stop();
});

// ── The model step ─────────────────────────────────────────────────────────────────────────────────────────────────

/** A cloud team before paying for fleetd's computers: their plans on offer. */
const toBuy = (): BillingState => ({ ...BILLING_SAMPLES.none, providedOn: true });
/** A cloud team whose fleetd's computers are bought, their runner joined. */
const runner = (): Machine => machine({ machineId: "hosted", name: "fleetd's computers", runner: true, boxPubKey: "Az+6kf/abi0V7SO+sn4h++sIgyPoNDAneLBDFaJf3TA=" });
/** A button inside one step: the repo's and the model's both say Change. */
const clickIn = async (id: string, name: string) => {
  const b = [...host.querySelectorAll<HTMLButtonElement>(`[data-step="${id}"] button`)].find((x) => x.textContent.trim() === name);
  if (b === undefined) throw new Error(`no button ${name} in step ${id}: ${host.textContent}`);
  await act(async () => {
    b.click();
    await Promise.resolve();
  });
  await settle();
};
/** The repo picked on step 1, as the page keeps it across GitHub's and Stripe's trips. */
const keepRepo = (extra: Record<string, unknown> = {}) => window.localStorage.setItem("fleetd.start.sam", JSON.stringify({ repo: "sam-dev/notes-api", ...extra }));
const provider = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('[aria-label="Model"] [role=radio]')].find((b) => b.textContent.startsWith(name));
const chooseProvider = async (name: string) => {
  await act(async () => {
    provider(name)?.click();
    await Promise.resolve();
  });
  await settle();
};
const field = (label: string) => host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
const type = async (label: string, value: string) => {
  const input = field(label);
  if (input === null) throw new Error(`no field ${label} in: ${host.textContent}`);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
};
const step = (id: string) => host.querySelector(`[data-step="${id}"]`)?.textContent ?? "";
const settleLong = async () => {
  for (let i = 0; i < 10; i++) await settle();
};

it("Connect a model offers Claude and Antigravity side by side as equals, Claude first when neither is connected", async () => {
  billing = toBuy();
  keepRepo();
  const stop = await render({});
  await until("start.model");
  expect(step("model")).toContain("Connect a model");
  expect([...host.querySelectorAll('[aria-label="Model"] [role=radio]')].map((b) => b.textContent)).toEqual(["ClaudeAnthropic · Claude Code", "AntigravityGoogle · Gemini"]);
  expect(provider("Claude")?.getAttribute("aria-checked")).toBe("true");
  // Claude: the subscription's token or the workspace's API key; before paying, its own sign-in can come after the checkout.
  expect(host.textContent).toContain("claude setup-token");
  expect(button("No terminal? Sign in after you subscribe")).toBeDefined();
  // Antigravity on the cloud before paying: the Gemini key, and Google's sign-in after the checkout.
  await chooseProvider("Antigravity");
  expect(provider("Antigravity")?.getAttribute("aria-checked")).toBe("true");
  expect(readKept("sam").model).toBe("google");
  expect(field("Gemini API key")).not.toBeNull();
  expect(button("No terminal? Sign in after you subscribe")).toBeDefined();
  expect(host.textContent).not.toContain("Sign in with Google");
  stop();
});

it("a Gemini key ticks Antigravity only once Google took it: one refused keeps the step open in Google's words", async () => {
  billing = toBuy();
  keepRepo({ model: "google" });
  geminiWorks = false;
  const stop = await render({ machines: [runner()] });
  await until("start.model");
  await type("Gemini API key", "AIza-bad");
  await click("Connect");
  await settleLong();
  expect(sealed.at(-1)).toMatchObject({ account: "gemini", key: "AIza-bad" });
  expect(calls.some((c) => c.tool === "gemini_key_test")).toBe(true);
  expect(screen()).toBe("start.model");
  expect(host.textContent).toContain("Google refused the key (HTTP 400): API key not valid.");
  geminiWorks = true;
  await type("Gemini API key", "AIza-good");
  await click("Connect");
  await settleLong();
  await until("start.start");
  expect(step("model")).toContain("Antigravity · Gemini API key");
  stop();
});

it("a key Claude refuses keeps the model step open with Claude's words, and one that works ticks it", async () => {
  billing = toBuy();
  keepRepo();
  keyWorks = false;
  const stop = await render({ machines: [runner()] });
  await until("start.model");
  await click("API key");
  await type("API key", "sk-ant-api03-bad");
  await click("Connect");
  await settleLong();
  expect(sealed.at(-1)).toMatchObject({ account: "hub_api", key: "sk-ant-api03-bad" });
  expect(screen()).toBe("start.model");
  expect(host.textContent).toContain("Claude refused this key: it isn't a valid API key.");
  keyWorks = true;
  await type("API key", "sk-ant-api03-good");
  await click("Connect");
  await settleLong();
  await until("start.start");
  expect(step("model")).toContain("Claude · API key");
  stop();
});

it("with fleetd's computers bought, Claude's own sign-in runs there and is tested as the person's subscription before it ticks", async () => {
  billing = { ...BILLING_SAMPLES.plan, providedOn: true };
  keepRepo();
  const stop = await render({ machines: [runner()] });
  await until("start.model");
  expect(host.textContent).toContain("Log in to Claude on fleetd's computers");
  expect(host.textContent).not.toContain("claude setup-token");
  await click("Log in to Claude");
  await settle();
  expect(calls.find((c) => c.tool === "machine_claude_login")?.input).toEqual({ machineId: "hosted" });
  expect(shell.openExternal).toHaveBeenCalledWith("https://claude.ai/oauth/authorize?x=1");
  await type("Code from Claude", "abc#123");
  await click("Sign in");
  await settleLong();
  expect(calls.filter((c) => c.tool === "machine_claude_login").at(-1)?.input).toEqual({ machineId: "hosted", code: "abc#123" });
  expect(calls.find((c) => c.tool === "claude_account_test")?.input).toEqual({ account: "mine" });
  await until("start.start");
  expect(step("model")).toContain("Claude · Subscription");
  stop();
});

it("before paying, the sign-in can wait for the checkout: Start opens, and the model step says the sign-in comes after", async () => {
  billing = toBuy();
  keepRepo({ model: "google" });
  const stop = await render({});
  await until("start.model");
  await click("No terminal? Sign in after you subscribe");
  await until("start.start");
  expect(step("model")).toContain("Antigravity · sign in after you subscribe");
  expect(button("Subscribe and start")).toBeDefined();
  // Change opens the step again.
  await clickIn("model", "Change");
  await until("start.model");
  stop();
});

it("Start says who merges and how to switch, and a business purchase asks Stripe for the VAT number", async () => {
  billing = toBuy();
  keepRepo();
  leadsRunOn = { kind: "account", account: { kind: "person", personId: "p_sam" } };
  const stop = await render({});
  await until("start.start");
  expect(step("start")).toContain("Its lead reads sam-dev/notes-api and tells you what it would do first.");
  // Let fleetd merge is a switch whose state shows: off for a new bot, on once flipped.
  const merges = () => host.querySelector<HTMLButtonElement>('[data-step="start"] [data-merges] [role="switch"]');
  expect(merges()?.getAttribute("aria-checked")).toBe("false");
  expect(step("start")).toContain("Let fleetd mergeYou merge its PRs on GitHub once reviewed and green. Switch it later in the bot's settings.");
  act(() => merges()?.click());
  await settle();
  expect(merges()?.getAttribute("aria-checked")).toBe("true");
  expect(step("start")).toContain("fleetd merges its PRs once reviewed and green.");
  await click("Buying for a business? Add your VAT number");
  expect(step("start")).toContain("Stripe asks for your VAT number, business name and address.");
  await click("Subscribe and start");
  expect(shell.billingOpen).toHaveBeenCalledWith("sam", expect.objectContaining({ business: true, return: "/#/start" }));
  stop();
});

// ── Self-hosted ────────────────────────────────────────────────────────────────────────────────────────────────────

it("self-hosted: Antigravity already signed in on the workspace's machine is picked first and ticks by itself", async () => {
  keepRepo();
  const stop = await render({ cloud: false, machines: [machine({ status: "degraded", degradedReason: "claude is not logged in" })], google: [{ machineId: "devbox", signedIn: "Google AI Pro" }] });
  await until("start.start");
  expect(step("model")).toContain("Antigravity · Signed in on devbox");
  expect(step("start")).toContain("Runs on devbox");
  stop();
});

it("self-hosted: Google's sign-in on the workspace's machine opens Google's page, and the code finishes it", async () => {
  keepRepo({ model: "google" });
  const stop = await render({ cloud: false, machines: [machine({ status: "degraded", degradedReason: "claude is not logged in" })], google: [{ machineId: "devbox" }] });
  await until("start.model");
  expect(host.textContent).toContain("Sign in to Google on devbox, so its agents can run Antigravity.");
  await click("Sign in with Google");
  await settle();
  expect(calls.find((c) => c.tool === "machine_antigravity_login")?.input).toEqual({ machineId: "devbox" });
  expect(shell.openExternal).toHaveBeenCalledWith("https://accounts.google.com/o/oauth2/auth?x=1");
  await type("Code from Google", "4/0Ab-code");
  await click("Sign in");
  await settleLong();
  expect(calls.filter((c) => c.tool === "machine_antigravity_login").at(-1)?.input).toEqual({ machineId: "devbox", code: "4/0Ab-code" });
  await until("start.start");
  expect(step("model")).toContain("Antigravity · Signed in on devbox");
  stop();
});

it("self-hosted: Claude logged in on the machine ticks it; Change and Antigravity, signed in too, is used with one press", async () => {
  keepRepo();
  const stop = await render({ cloud: false, machines: [machine()], google: [{ machineId: "devbox", signedIn: "Google AI Pro" }] });
  // Both connected: Claude first.
  await until("start.start");
  expect(step("model")).toContain("Claude · Logged in on devbox");
  await clickIn("model", "Change");
  await until("start.model");
  await chooseProvider("Antigravity");
  expect(host.textContent).toContain("Signed in on devbox");
  await click("Use Antigravity");
  await until("start.start");
  expect(step("model")).toContain("Antigravity · Signed in on devbox");
  stop();
});

it("Start on Antigravity, on a workspace still on the default it started with, makes it the workspace's default profile first, then the bot with its intro", async () => {
  keepRepo();
  const stop = await render({ cloud: false, machines: [machine()], google: [{ machineId: "devbox", signedIn: "Google AI Pro" }] });
  await until("start.start");
  await clickIn("model", "Change");
  await chooseProvider("Antigravity");
  await click("Use Antigravity");
  await until("start.start");
  await click("Start");
  await settleLong();
  const tools = calls.map((c) => c.tool);
  expect(calls.find((c) => c.tool === "profile_create")?.input).toMatchObject({ name: "antigravity", model: "gemini-4-neon", effort: "high", default: true, lead: true });
  expect(tools.indexOf("profile_create")).toBeLessThan(tools.indexOf("project_add"));
  expect(calls.find((c) => c.tool === "project_add")?.input).toMatchObject({ machineId: "devbox", intro: true });
  stop();
});

it("Start on a provider a profile already runs on makes that one the default; on the one the default runs on, nothing changes", async () => {
  keepRepo({ model: "google" });
  const profiles = [...STARTING, { id: 4, name: "gemini", model: "gemini-4-argon", default: false }];
  let stop = await render({ cloud: false, machines: [machine()], google: [{ machineId: "devbox", signedIn: "Google AI Pro" }], profiles });
  await until("start.start");
  await click("Start");
  await settleLong();
  expect(calls.find((c) => c.tool === "profile_update")?.input).toEqual({ id: 4, default: true, lead: true });
  expect(calls.some((c) => c.tool === "profile_create")).toBe(false);
  stop();
  act(() => root.unmount());
  host.remove();
  keepRepo({ model: "claude" });
  stop = await render({ cloud: false, machines: [machine()], profiles });
  await until("start.start");
  await click("Start");
  await settleLong();
  expect(calls.some((c) => c.tool === "profile_update" || c.tool === "profile_create")).toBe(false);
  expect(calls.some((c) => c.tool === "project_add")).toBe(true);
  stop();
});

it("Start on Antigravity, on a workspace whose default a person set, changes nothing of the workspace's: only the bot's lead runs on it", async () => {
  keepRepo({ model: "google" });
  // A person made `opus` the default in Settings › Providers.
  const set = [
    { id: 1, name: "high", model: "claude-opus-5-5", default: false, note: STARTING_NOTE },
    { id: 2, name: "medium", model: "claude-opus-5-5", default: false },
    { id: 3, name: "opus", model: "claude-opus-5-5", default: true, note: "Ours", updatedAt: "2026-11-20T00:00:00Z" },
  ];
  let stop = await render({ cloud: false, machines: [machine()], google: [{ machineId: "devbox", signedIn: "Google AI Pro" }], profiles: set });
  await until("start.start");
  await click("Start");
  await settleLong();
  // No Antigravity profile yet: one is made, neither the default nor the lead's, and the bot's lead runs on it.
  expect(calls.find((c) => c.tool === "profile_create")?.input).toEqual({ name: "antigravity", note: "Antigravity, connected in Get started.", model: "gemini-4-neon", effort: "high" });
  expect(calls.some((c) => c.tool === "profile_update")).toBe(false);
  expect(calls.find((c) => c.tool === "project_add")?.input).toMatchObject({ machineId: "devbox", intro: true, leadProfile: "antigravity" });
  stop();
  act(() => root.unmount());
  host.remove();
  // The default `high` edited by a person (set apart from `medium`), with an Antigravity profile there: that one, untouched.
  keepRepo({ model: "google" });
  const edited = [
    { id: 1, name: "high", model: "claude-sonnet-5-5", default: true, note: STARTING_NOTE, updatedAt: "2026-11-20T00:00:00Z" },
    { id: 2, name: "medium", model: "claude-opus-5-5", default: false },
    { id: 4, name: "gemini", model: "gemini-4-argon", default: false },
  ];
  stop = await render({ cloud: false, machines: [machine()], google: [{ machineId: "devbox", signedIn: "Google AI Pro" }], profiles: edited });
  await until("start.start");
  await click("Start");
  await settleLong();
  expect(calls.some((c) => c.tool === "profile_update" || c.tool === "profile_create")).toBe(false);
  expect(calls.find((c) => c.tool === "project_add")?.input).toMatchObject({ machineId: "devbox", intro: true, leadProfile: "gemini" });
  stop();
});

it("with Claude and Antigravity both connected, the step picks the one the workspace's default runs on", async () => {
  keepRepo();
  const onGoogle = [
    { id: 1, name: "high", model: "claude-opus-5-5", default: false, note: STARTING_NOTE },
    { id: 2, name: "medium", model: "claude-opus-5-5", default: false },
    { id: 4, name: "gemini", model: "gemini-4-argon", default: true },
  ];
  const stop = await render({ cloud: false, machines: [machine()], google: [{ machineId: "devbox", signedIn: "Google AI Pro" }], profiles: onGoogle });
  await until("start.start");
  expect(step("model")).toContain("Antigravity · Signed in on devbox");
  await click("Start");
  await settleLong();
  // Already on it: nothing of the profiles changes, and the bot runs on the workspace's.
  expect(calls.some((c) => c.tool === "profile_update" || c.tool === "profile_create")).toBe(false);
  expect(calls.find((c) => c.tool === "project_add")?.input).not.toHaveProperty("leadProfile");
  stop();
});

it("an owner whose workspace has a bot but no model reaching its agents still has the model step; once it does, the workspace's bots", async () => {
  billing = toBuy();
  keepRepo();
  const stop = await render({ machines: [runner()], projects: [bot("web", "website")] });
  await until("start.model");
  stop();
  act(() => root.unmount());
  host.remove();
  leadsRunOn = { kind: "account", account: { kind: "person", personId: "p_sam" } };
  billing = { ...BILLING_SAMPLES.plan, providedOn: true };
  const again = await render({ machines: [runner()], projects: [bot("web", "website")] });
  await until("start.project");
  again();
});
