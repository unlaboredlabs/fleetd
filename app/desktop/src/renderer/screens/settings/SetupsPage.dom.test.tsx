// @vitest-environment happy-dom
// Settings › AI & models with the Recommended setup over its rows: the page waits for it rather than let it push them
// down, and when it comes later all the same, the rows stay under the pointer. Unread, it says so only where a setup
// could be on; a workspace that doesn't serve setups is never asked. One that comes because the person just connected a
// provider on the page is brought into view, once its row has said it works and unless they are at something else.
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AiSetup, AiSetupModel, AiSetupsGetOutput } from "../../../shared/contracts";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { domRoot, fakeHub, type Call } from "../dom.test-util";
import { AiPage } from "./Ai";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const OPUS: AiSetupModel = { company: "claude", model: "claude-opus-5-6", name: "Opus 5.6" };
const CLAUDE: AiSetup = { id: "claude", companies: ["claude"], lead: OPUS, agents: [OPUS], reviews: [OPUS], reviewed: "One", rules: ["Agents run on Opus 5.6."] };
/** How tall the section stands over the rows: as read, with its notice that something changed, and unread. */
const TALL = { read: 200, changed: 240, unread: 90 };

let view: AiSetupsGetOutput;
let connected: string[];
/** The models the connected Claude key serves. */
let serves: string[];
/** Someone signed in with their own Claude plan, no key. */
let plan: boolean;
/** What OpenAI says of the key saved on the page; none saved yet. */
let key: { works: boolean; saved: boolean };
/** Each glide of the page, as where it started. */
let glides: unknown[];
/** How long the setups take to come, and whether they come at all. */
let late: number;
let fails: boolean;

const dom = domRoot();
let minutes = 0;
beforeEach(() => {
  // Each test a minute on, so what the one before connected is long past.
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 9, 10, minutes++) });
  view = { canEdit: true, setups: [CLAUDE] };
  connected = ["claude"];
  serves = ["claude-opus-5-6"];
  plan = false;
  late = 0;
  fails = false;
  key = { works: true, saved: false };
  glides = [];
  // As a built app's stylesheet has it.
  document.head.innerHTML = "<style>* { --dur-panel-in: .28s }</style>";
  HTMLElement.prototype.animate = function (this: HTMLElement, frames: Keyframe[], how: KeyframeAnimationOptions) {
    if (this.parentElement?.dataset["screen"] === "settings.ai") glides.push([frames[0]?.["transform"], how.duration]);
    return {} as Animation;
  };
  vi.stubGlobal("fleetd", {
    platform: "linux",
    fixture: null,
    openExternal: () => undefined,
    secret: {
      claudeAccount: () => {
        key.saved = true;
        connect("openai");
        return Promise.resolve({ ok: true, output: {} });
      },
    },
  });
  // happy-dom lays nothing out: the rows stand under whatever the section takes.
  vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(() => {
    const section = document.querySelector<HTMLElement>("[data-part='ai.setup']");
    if (section === null) return 60;
    return 60 + (section.dataset["unread"] !== undefined ? TALL.unread : section.textContent.includes("no longer matches") ? TALL.changed : TALL.read);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const connect = (company: string) => {
  connected = [...connected, company];
  view = { canEdit: true, setups: [CLAUDE] };
};
const AT = "2026-12-09T10:00:00.000Z";
const SAM = { personId: "p_aaaaaaaa", name: "Sam" };

const answer = async (tool: string, input: unknown) => {
  switch (tool) {
    case "ai_setups_get": {
      const [failed, out] = [fails, view];
      if (late > 0) await new Promise((r) => setTimeout(r, late));
      return failed ? { ok: false as const, error: { code: "internal", message: "database is locked" } } : { ok: true as const, output: out };
    }
    case "ai_models_get":
      return { ok: true as const, output: { canEdit: true, companies: ["claude", "openai", "google"].map((company) => ({ company, connected: connected.includes(company), models: company === "claude" ? serves.map((id) => ({ id })) : [] })) } };
    case "claude_accounts_get":
      return { ok: true as const, output: { leadsRunOn: { kind: "machine_login" }, settings: { membersUseHubApi: true }, people: [], ...(plan || view.setups.length === 0 ? { me: { person: SAM, mayUseHubApi: false, runsOn: { kind: "machine_login" }, ...(plan ? { subscription: { sealedOn: [], connectedAt: AT, signedIn: true } } : {}) } } : connected.includes("claude") ? { hubApi: { sealedOn: [], updatedAt: "2026-12-09T10:00:00.000Z" } } : {}) } };
    case "claude_signin":
      plan = true;
      view = { canEdit: true, setups: [CLAUDE] };
      return { ok: true as const, output: { signedIn: true } };
    case "claude_account_test":
      return { ok: true as const, output: { test: { at: AT, machineId: "devbox", ok: true } } };
    case "claude_subscription_remove":
      plan = false;
      view = { canEdit: true, setups: [] };
      return { ok: true as const, output: {} };
    case "hub_info":
      return { ok: true as const, output: { version: "0.9.0", protocol: 1, busy: [], admin: true, me: { ...SAM, role: "owner", createdAt: AT } } };
    case "openai_status":
      return { ok: true as const, output: { keyIn: [], ...(key.saved ? { teamKey: { sealedOn: [], updatedAt: AT } } : {}) } };
    case "openai_key_test":
      return { ok: true as const, output: { test: { at: AT, machineId: "devbox", ok: key.works, ...(key.works ? {} : { error: "OpenAI refused this key." }) } } };
    case "model_accounts_get":
      return { ok: true as const, output: { provider: (input as { provider: string }).provider, leadsRunOn: { kind: "machine_login" }, settings: { membersUseHubApi: true }, me: { person: SAM, mayUseHubApi: false, runsOn: { kind: "machine_login" } } } };
    case "model_signin":
      if ((input as { code?: string }).code === undefined) return { ok: true as const, output: { loginUrl: "https://auth.openai.com/authorize?state=o1" } };
      connect("openai");
      return { ok: true as const, output: { signedIn: "ChatGPT Pro" } };
    default:
      return { ok: false as const, error: { code: "not_found", message: `${tool} isn't faked` } };
  }
};

const pass = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

const open = async (features: string[] = ["ai_setups"]) => {
  const calls: Call[] = [];
  const fake = fakeHub(answer, calls);
  const layer = createDataLayer(fake.hub);
  await act(async () => {
    dom.root.render(
      <UiProvider>
        <DataProvider layer={layer}>
          <AiPage />
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    fake.push({ t: "state", state: { phase: "live", hub: "devbox:4710", protocol: 1, features } });
    fake.push({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects: [] } } as never);
    await Promise.resolve();
  });
  await pass(20);
  return { calls, again: async (tool?: string) => {
    act(() => void layer.queryClient.invalidateQueries(tool === undefined ? {} : { queryKey: ["call", tool] }));
    await pass(20);
  } };
};
const rows = () => dom.host.querySelector("[data-part='ai']");
const section = () => dom.host.querySelector<HTMLElement>("[data-part='ai.setup']");
const page = () => dom.host.querySelector<HTMLElement>("[data-screen='settings.ai']");
const scrolled = () => page()?.scrollTop;

it("shows its rows and the setup over them together, once the setup is read", async () => {
  late = 2000;
  await open();
  expect(rows()).toBeNull();
  expect(dom.host.textContent).toBe("AI & modelsLoading…");
  await pass(2000);
  expect(section()?.textContent).toContain("Opus 5.6");
  expect(rows()).not.toBeNull();
  expect(scrolled()).toBe(0);
});

it("waits three seconds at most, and a setup that comes after that leaves the rows where they are", async () => {
  late = 5000;
  await open();
  await pass(3000);
  expect(rows()).not.toBeNull();
  expect(section()).toBeNull();
  await pass(2000);
  expect(section()).not.toBeNull();
  await pass(5000);
  expect(scrolled()).toBe(TALL.read);
  expect(glides).toEqual([]);
});

it("leaves the rows where they are when a provider is connected while the page is open", async () => {
  view = { canEdit: true, setups: [] };
  connected = [];
  const page = await open();
  expect(rows()).not.toBeNull();
  expect(section()).toBeNull();
  view = { canEdit: true, setups: [CLAUDE] };
  connected = ["claude"];
  await page.again();
  expect(section()).not.toBeNull();
  await pass(5000);
  expect(scrolled()).toBe(TALL.read);
  expect(glides).toEqual([]);
});

it("follows the models a connected provider serves: another key or endpoint brings the setup, and takes it away", async () => {
  view = { canEdit: true, setups: [] };
  serves = ["claude-opus-5-5"];
  const page = await open();
  expect(section()).toBeNull();
  // Saving a key or endpoint reads the models again, not the setups.
  view = { canEdit: true, setups: [CLAUDE] };
  serves = ["claude-opus-5-6"];
  await page.again("ai_models_get");
  expect(section()?.textContent).toContain("Turn on");
  view = { canEdit: true, setups: [] };
  serves = ["claude-opus-5-5"];
  await page.again("ai_models_get");
  expect(section()).toBeNull();
});

it("follows a Claude sign-in and sign-out where the models read the same: an unknown machine login counts as connected", async () => {
  view = { canEdit: true, setups: [] };
  await open();
  expect(section()).toBeNull();
  const press = async (within: () => ParentNode | null, text: string) => {
    const button = [...(within()?.querySelectorAll<HTMLElement>("button, [role='menuitem']") ?? [])].filter((b) => b.textContent.trim() === text).at(-1);
    if (button === undefined) throw new Error(`no ${text}`);
    await act(async () => {
      button.click();
      await Promise.resolve();
    });
    await pass(1100);
  };
  const row = () => dom.host.querySelector("[data-company='claude']");
  await press(row, "Sign in");
  expect(section()?.textContent).toContain("Turn on");
  await press(row, "Remove");
  await press(() => document.querySelector("[role='dialog']"), "Remove");
  expect(section()).toBeNull();
});

/** With nothing connected, the person's own OpenAI: `name` pressed on its row, `value` typed and sent. */
const connectHere = async (name: string, value: string, send: string) => {
  view = { canEdit: true, setups: [] };
  connected = [];
  const { again } = await open();
  const row = () => dom.host.querySelector<HTMLElement>("[data-company='openai']");
  const press = async (text: string) => {
    await act(async () => {
      [...(row()?.querySelectorAll("form button, button") ?? [])].filter((b) => b.textContent.trim() === text).map((b) => b as HTMLElement).at(-1)?.click();
      await Promise.resolve();
    });
    await pass(20);
  };
  await press(name);
  const field = row()?.querySelector("input");
  if (field == null) throw new Error(`no field after ${name}`);
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await press(send);
  return again;
};

it.each([
  ["key", "Use an API key", "sk-own", "Save"],
  ["sign-in", "Sign in", "http://localhost:1455/auth/callback?code=c1", "Sign in"],
])("brings the setup into view once the person's own %s has shown it works", async (_name, open, value, send) => {
  await connectHere(open, value, send);
  expect(section()).not.toBeNull();
  expect(scrolled()).toBe(TALL.read);
  expect(glides).toEqual([]);
  await pass(1000);
  expect(scrolled()).toBe(0);
  expect(glides).toEqual([[`translateY(-${String(TALL.read)}px)`, 280]]);
});

it("does so without motion where motion is reduced", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduced-motion"), addEventListener: () => undefined, removeEventListener: () => undefined }));
  await connectHere("Use an API key", "sk-own", "Save");
  await pass(1000);
  expect(scrolled()).toBe(0);
  expect(glides).toEqual([]);
});

const add = (html: string) => {
  const el = document.createElement("div");
  el.innerHTML = html;
  page()?.append(el);
  return el.firstElementChild as HTMLElement;
};
it.each([
  ["has scrolled", () => page()?.scrollTo({ top: TALL.read + 80 }), TALL.read + 80],
  ["is typing", () => add("<input>").focus(), TALL.read],
  ["has a menu open", () => void add("<div role='menu'></div>"), TALL.read],
  ["has a dialog open", () => void add("<div role='dialog' data-state='open'></div>"), TALL.read],
])("leaves the page alone when the person %s", async (_name, does, at) => {
  await connectHere("Use an API key", "sk-own", "Save");
  does();
  await pass(5000);
  expect(scrolled()).toBe(at);
  expect(glides).toEqual([]);
});

it("moves nothing for a key that is refused", async () => {
  key.works = false;
  await connectHere("Use an API key", "sk-own", "Save");
  await pass(5000);
  expect(section()).not.toBeNull();
  expect(scrolled()).toBe(TALL.read);
  expect(glides).toEqual([]);
});

it("lets a setup that is on grow in place, for its notice to be seen", async () => {
  view = { canEdit: true, setups: [CLAUDE], on: { setup: CLAUDE, drift: [] } };
  const page = await open();
  view = { canEdit: true, setups: [CLAUDE], on: { setup: CLAUDE, drift: ["Leads now run on Opus 5.5, high"] } };
  await page.again();
  expect(section()?.textContent).toContain("no longer matches");
  expect(scrolled()).toBe(0);
});

it("says calmly that a setup couldn't be read, and Try again brings it in place", async () => {
  fails = true;
  await open();
  await pass(1000);
  expect(section()?.textContent).toBe("Recommended setupCouldn’t load this just now. A setup that is on stays on.Try again");
  expect(dom.host.textContent).not.toContain("database");
  fails = false;
  await act(async () => {
    section()?.querySelector("button")?.click();
    await Promise.resolve();
  });
  await pass(20);
  expect(section()?.textContent).toContain("Opus 5.6");
  expect(scrolled()).toBe(0);
});

it.each([["nothing", []], ["only Google", ["google"]]])("with %s connected, a failed read shows nothing at all", async (_name, companies) => {
  connected = companies;
  fails = true;
  await open();
  await pass(1000);
  expect(rows()).not.toBeNull();
  expect(section()).toBeNull();
  expect(dom.host.textContent).not.toContain("Couldn’t load this just now. A setup");
});

it("on a workspace that doesn't serve setups, shows its rows at once and never asks", async () => {
  const { calls } = await open([]);
  expect(rows()).not.toBeNull();
  expect(section()).toBeNull();
  expect(calls.filter((c) => c.tool.startsWith("ai_setup"))).toEqual([]);
});
