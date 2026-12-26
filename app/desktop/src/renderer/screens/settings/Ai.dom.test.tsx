// @vitest-environment happy-dom
// Settings › AI's companies: three equal rows, each its name, how it is connected, and its controls. Sign in brings the
// person's own plan, its sign-in in place; an admin's quiet Use an API key adds the workspace's key, sealed by main.
// Once connected, the row's ⋯ menu holds the rest (add another account, test, replace, the members' check, sign out,
// remove); Claude's accounts list under its row, each with its room left and its own Remove. A member has one way, their own plan: Sign in alone, never a greyed key.
import { act } from "react";
import { expect, it, vi } from "vitest";
import type { AntigravityStatusOutput, ClaudeAccountsGetOutput, OpenaiStatusOutput } from "../../../shared/contracts";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { click, domRoot, fakeHub, LIVE, settle, type Call } from "../dom.test-util";
import { AiPage, PersonalPlans } from "./Ai";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const AT = "2026-12-09T10:00:00.000Z";
const SAM = { personId: "p_aaaaaaaa", name: "Sam" };

let role: "owner" | "member";
let claude: ClaudeAccountsGetOutput;
let google: AntigravityStatusOutput;
let xai: OpenaiStatusOutput;
let openai: OpenaiStatusOutput;
let openaiPlan: string | undefined;
let noCredits: boolean;
/** How many people the workspace has, as hub_info says; undefined on one from before it did. */
let people: number | undefined;
/** This person's work on Google and OpenAI, when it can't run there. */
let refusedElsewhere: { signedIn: boolean } | undefined;
/** What ended this person's own sign-ins on Google, OpenAI and xAI. */
let ended: string | undefined;
/** The companies connected in the workspace. */
let connected: string[];
/** Whether Google takes the key `gemini_key_test` checks. */
let geminiWorks: boolean;
/** What the page handed main to seal. */
let sealed: Record<string, unknown>[];
/** When set, `claudeAccount` refuses `mine` with this error (mimics the hub's pre-save trial refusal). */
let refuseToken: { code: string; message: string; fix?: string } | null;

const dom = domRoot({
  before: () => {
    role = "owner";
    claude = { leadsRunOn: { kind: "machine_login" }, settings: { membersUseHubApi: true }, me: { person: SAM, mayUseHubApi: false, runsOn: { kind: "machine_login" } }, people: [] };
    google = { machines: [{ machineId: "devbox", checked: true }], keyIn: [] };
    openai = { keyIn: [] };
    xai = { keyIn: [] };
    openaiPlan = undefined;
    noCredits = false;
    people = undefined;
    refusedElsewhere = undefined;
    ended = undefined;
    connected = [];
    geminiWorks = false;
    sealed = [];
    refuseToken = null;
    vi.stubGlobal("fleetd", {
      platform: "linux",
      fixture: null,
      openExternal: () => undefined,
      secret: {
        claudeAccount: (_hub: string, request: Record<string, unknown>) => {
          sealed.push(request);
          if (request["account"] === "mine" && refuseToken !== null) return Promise.resolve({ ok: false, error: refuseToken });
          const key = { sealedOn: [{ machineId: "devbox", fingerprint: "ab12cd34" }], updatedAt: AT };
          if (request["account"] === "gemini") google = { ...google, teamKey: key };
          if (request["account"] === "xai") xai = { ...xai, teamKey: key };
          if (request["account"] === "openai") openai = { ...openai, teamKey: key };
          if (request["account"] === "hub_api") claude = { ...claude, hubApi: key };
          if (request["account"] === "mine" && claude.me !== undefined) {
            claude = { ...claude, me: { ...claude.me, runsOn: { kind: "account", account: { kind: "person", personId: SAM.personId } }, subscription: { connectedAt: AT, sealedOn: key.sealedOn } } };
          }
          return Promise.resolve({ ok: true, output: {} });
        },
      },
    });
  },
  after: () => vi.unstubAllGlobals(),
});

const answer = (tool: string, input: unknown) => {
  const ok = (output: unknown) => Promise.resolve({ ok: true as const, output });
  const plan = (provider: string) => ({
    provider,
    leadsRunOn: { kind: "machine_login" },
    settings: claude.settings,
    me: { person: SAM, mayUseHubApi: false, runsOn: { kind: "machine_login" }, ...(ended === undefined ? {} : {
      subscription: { connectedAt: AT, sealedOn: [], lastTest: { at: AT, machineId: "devbox", ok: false, error: ended } },
    }), ...(provider === "openai" && openaiPlan !== undefined ? {
      subscription: { connectedAt: AT, sealedOn: [], plan: openaiPlan },
      accounts: [{ account: { kind: "person", personId: SAM.personId }, connectedAt: AT, sealedOn: [], plan: openaiPlan, room: 81 }],
    } : {}) },
  });
  const refused = (provider: string) => ({
    ...plan(provider),
    me: {
      person: SAM,
      mayUseHubApi: false,
      runsOn: { kind: "refused", message: "Your work on it waits.", fix: "Sign in." },
      ...(refusedElsewhere?.signedIn === true ? { subscription: { connectedAt: AT, sealedOn: [] } } : {}),
    },
  });
  switch (tool) {
    case "hub_info":
      return ok({ version: "0.9.0", protocol: 1, busy: [], admin: role === "owner", people, me: { ...SAM, role, createdAt: AT } });
    case "claude_accounts_get":
      return ok(claude);
    case "antigravity_status":
      return ok(google);
    case "xai_status":
      return ok(xai);
    case "ai_models_get":
      return ok({ companies: [...connected.map((company) => ({ company, connected: true, models: [] })), { company: "xai", connected: false, models: [{ name: "Grok 4.7" }, { name: "Grok 4.6" }] }] });
    case "ai_presets_get":
      return ok({ presets: [] });
    case "ai_chip_catalog":
      return ok({ models: openai.teamKey === undefined ? [] : [{ model: "gpt-6.3-astra", name: "GPT-6.3 Astra", efforts: ["high"], speeds: [] }] });
    case "openai_key_test":
      return ok({ test: { at: AT, machineId: "devbox", ok: true } });
    case "xai_key_test":
      return ok({ test: { at: AT, machineId: "devbox", ok: false, error: "xAI rejected this key. Check it and try again." } });
    case "xai_key_remove":
      xai = { keyIn: [] };
      return ok({ ok: true });
    case "openai_status":
      return ok(openai);
    case "model_accounts_get":
      return ok((refusedElsewhere === undefined ? plan : refused)((input as { provider: string }).provider));
    case "ai_picks_get":
      return ok({ leads: { auto: true }, agents: { auto: true }, autoLead: { model: "claude-opus-5-6" }, models: [{ id: "claude-opus-5-6", company: "claude", name: "Opus 5.6", efforts: ["high"], defaultEffort: "high" }] });
    case "usage_status":
      return ok({ machines: [] });
    case "profiles_list":
      return ok({ profiles: [], models: [], modelsFrom: "builtin", efforts: ["high"] });
    case "claude_settings_set":
      claude = { ...claude, settings: { membersUseHubApi: (input as { membersUseHubApi: boolean }).membersUseHubApi } };
      return ok({ settings: claude.settings });
    case "gemini_key_test": {
      // Saved, then checked at once: Google refuses it, and the row says so in Google's words.
      const test = geminiWorks ? { at: AT, machineId: "devbox", ok: true } : { at: AT, machineId: "devbox", ok: false, error: "Google refused the key (HTTP 400): API key not valid" };
      if (google.teamKey !== undefined) google = { ...google, teamKey: { ...google.teamKey, lastTest: test } };
      return ok({ test });
    }
    case "gemini_key_remove": {
      const { teamKey: _gone, ...rest } = google;
      google = rest;
      return ok({ ok: true });
    }
    case "claude_signin": {
      if (noCredits) return Promise.resolve({ ok: false as const, error: {
        code: "failed", reason: "claude_signin_needs_credits", message: "This workspace has no credits for fleetd's computers, so sign in with Claude Code instead.",
      } });
      const code = (input as { code?: string }).code;
      if (code === undefined) return ok({ loginUrl: "https://claude.ai/oauth/authorize?state=c1" });
      // A wrong code: Claude refuses it, and the sign-in waits on for the right one.
      if (code !== "right") return Promise.resolve({ ok: false as const, error: { code: "failed", message: "claude setup-token failed: OAuth error: Invalid code" } });
      const account = { kind: "person" as const, personId: SAM.personId };
      const subscription = { connectedAt: AT, sealedOn: [], signedIn: true as const };
      claude = { ...claude, me: { ...claude.me, person: SAM, mayUseHubApi: false, runsOn: { kind: "account", account }, subscription, accounts: [{ account, ...subscription }] } };
      return ok({ signedIn: true, me: claude.me });
    }
    case "claude_subscription_remove": {
      if (claude.me !== undefined) {
        const { subscription: _gone, accounts, ...rest } = claude.me;
        const kept = accounts?.filter(({ account }) => account.kind === "person" && (account.accountId ?? account.personId) !== (input as { accountId?: string }).accountId);
        claude = { ...claude, me: kept?.[0] ? { ...rest, subscription: kept[0], accounts: kept } : { ...rest, runsOn: { kind: "machine_login" } } };
      }
      return ok({ me: claude.me });
    }
    case "claude_account_test": {
      // Signed in, but the plan can't run agents yet: the hub records lastTest and the row says why once.
      const test = { at: AT, machineId: "devbox", ok: false, error: "Your Claude plan has reached its usage limit." };
      if ((input as { account?: string }).account === "mine" && claude.me?.subscription !== undefined) {
        claude = { ...claude, me: { ...claude.me, subscription: { ...claude.me.subscription, lastTest: test } } };
      }
      return ok({ test });
    }
    case "model_signin":
      if ((input as { code?: string }).code === undefined) return ok({ loginUrl: "https://auth.openai.com/authorize?state=o1" });
      openaiPlan = "ChatGPT Pro";
      return ok({ signedIn: "ChatGPT Pro" });
    default:
      return Promise.resolve({ ok: false as const, error: { code: "not_found", message: `${tool} isn't faked` } });
  }
};

const render = async (calls: Call[] = [], page = <AiPage />, live = LIVE) => {
  const fake = fakeHub(answer, calls);
  await act(async () => {
    dom.root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(fake.hub)}>{page}</DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    fake.push(live);
    fake.push({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects: [] } } as never);
    await Promise.resolve();
  });
  for (let i = 0; i < 4; i++) await settle();
  return fake;
};

const row = (company: string): HTMLElement => {
  const r = dom.host.querySelector<HTMLElement>(`[data-company='${company}']`);
  if (r === null) throw new Error(`no ${company} row`);
  return r;
};
/** A row as it reads at rest: its hover left out. */
const shown = (company: string): string => {
  const r = row(company).cloneNode(true) as HTMLElement;
  r.querySelectorAll("[data-hint]").forEach((h) => h.remove());
  return r.textContent;
};
const buttonIn = (el: ParentNode, text: string): HTMLButtonElement => {
  const b = [...el.querySelectorAll("button")].find((x) => x.textContent.trim() === text || x.getAttribute("aria-label") === text);
  if (b === undefined) throw new Error(`no button ${text}`);
  return b;
};
/** Opens a row's menu (Radix opens on pointerdown) and picks `item`. */
const pick = async (trigger: HTMLElement, item: string) => {
  await act(async () => {
    trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await Promise.resolve();
  });
  await settle();
  const items = [...document.querySelectorAll<HTMLElement>("[role='menuitem'], [role='menuitemcheckbox']")];
  const hit = items.find((i) => i.textContent.trim() === item);
  if (hit === undefined) throw new Error(`no ${item} in [${items.map((i) => i.textContent.trim()).join(", ")}]`);
  await click(hit);
};
const type = (el: HTMLInputElement, value: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });

it("offers Grok Build without a list of its models, and connects, tests and removes a workspace key", async () => {
  const calls: Call[] = [];
  await render(calls);
  expect(shown("xai")).toBe("Grok BuildUse an API keySign in");
  await click(buttonIn(row("xai"), "Use an API key"));
  const field = row("xai").querySelector<HTMLInputElement>("input[aria-label='Grok Build API key']");
  if (field === null) throw new Error("no key field");
  type(field, "xai-team");
  await click(buttonIn(row("xai"), "Save"));
  for (let i = 0; i < 3; i++) await settle();
  expect(sealed).toEqual([{ account: "xai", key: "xai-team", boxes: [] }]);
  expect(calls.some((call) => call.tool === "xai_key_test")).toBe(true);
  expect(shown("xai")).toContain("xAI rejected this key. Check it and try again.");
  await pick(buttonIn(row("xai"), "Grok Build's menu"), "Remove the API key");
  await click(buttonIn(document.body, "Remove"));
  for (let i = 0; i < 3; i++) await settle();
  expect(calls.some((call) => call.tool === "xai_key_remove")).toBe(true);
  expect(shown("xai")).toContain("Use an API key");
});

it("adds Google's API key in place, sealed by main, then reads it as connected and removes it from the menu", async () => {
  const calls: Call[] = [];
  await render(calls);
  await click(buttonIn(row("google"), "Use an API key"));
  expect(shown("google")).toContain("Owners, admins and members can use this key.");
  expect(shown("google")).not.toContain("free $1");
  const field = row("google").querySelector<HTMLInputElement>("input[aria-label='Google Antigravity API key']");
  if (field === null) throw new Error("no key field");
  type(field, "AIzaSy-team");
  await click(buttonIn(row("google"), "Save"));
  for (let i = 0; i < 3; i++) await settle();
  expect(sealed).toEqual([{ account: "gemini", key: "AIzaSy-team", boxes: [] }]);
  // Saved, it is checked at once, and a key Google refuses says so on its row.
  expect(calls.some((c) => c.tool === "gemini_key_test")).toBe(true);
  expect(row("google").textContent).toContain("Failed on devbox");
  expect(row("google").textContent).toContain("Google refused the key (HTTP 400): API key not valid.");
  // Keyed, Sign in stays for the person's own plan, and the rest is the menu's.
  expect(buttonIn(row("google"), "Sign in")).toBeDefined();
  expect(row("google").textContent).not.toContain("Use an API key");
  await pick(buttonIn(row("google"), "Google Antigravity's menu"), "Remove the API key");
  await click(buttonIn(document.body, "Remove"));
  for (let i = 0; i < 3; i++) await settle();
  expect(calls.some((c) => c.tool === "gemini_key_remove")).toBe(true);
  expect(shown("google")).toBe("Google AntigravityUse an API keySign in");
});

it("offers a preset as soon as a first provider is connected on the page", async () => {
  await render([], <AiPage />, { t: "state", state: { phase: "live", hub: "devbox:4710", protocol: 1, features: ["ai_chips"] } });
  expect(dom.host.textContent).toContain("Connect a model to add a preset.");
  await click(buttonIn(row("openai"), "Use an API key"));
  const field = row("openai").querySelector<HTMLInputElement>("input[aria-label='OpenAI API key']");
  if (field === null) throw new Error("no key field");
  type(field, "sk-team");
  await click(buttonIn(row("openai"), "Save"));
  for (let i = 0; i < 3; i++) await settle();
  expect(dom.host.textContent).not.toContain("Connect a model to add a preset.");
  expect(buttonIn(dom.host, "Add preset").disabled).toBe(false);
});

it("turns members' use of the workspace keys off from a keyed row's menu", async () => {
  claude = { ...claude, hubApi: { sealedOn: [{ machineId: "devbox", fingerprint: "ab12cd34" }], updatedAt: AT } };
  const calls: Call[] = [];
  await render(calls);
  expect(shown("claude")).toBe("ClaudeAPI keySign in");
  await pick(buttonIn(row("claude"), "Claude's menu"), "Members can use workspace keys");
  expect(calls.find((c) => c.tool === "claude_settings_set")?.input).toEqual({ membersUseHubApi: false });
  await click(buttonIn(row("openai"), "Use an API key"));
  expect(shown("openai")).toContain("Only owners and admins can use this key.");
});

/** Types `value` into the row's open sign-in and presses its Sign in. */
const code = async (company: string, value: string) => {
  const form = row(company).querySelector<HTMLFormElement>("form[aria-label='Sign in']");
  const field = form === null ? null : form.querySelector<HTMLInputElement>("input");
  if (form === null || field === null) throw new Error("no code field");
  type(field, value);
  await click(buttonIn(form, "Sign in"));
  for (let i = 0; i < 3; i++) await settle();
};

it.each(["AI & models", "Account"])("explains why Claude needs credits in %s and offers Claude Code instead of a retry", async (page) => {
  noCredits = true;
  await render([], page === "Account" ? <PersonalPlans /> : <AiPage />);
  await click(buttonIn(row("claude"), "Sign in"));
  await settle();
  expect(shown("claude")).toContain("This workspace has no credits for fleetd's computers, so sign in with Claude Code instead.");
  expect(shown("claude")).not.toMatch(/Couldn't start|Try again|Details/);
  await click(buttonIn(row("claude"), "Sign in with Claude Code instead"));
  expect(shown("claude")).toContain("claude setup-token");
});

it("points an extra Claude account to Billing without offering to replace the first account", async () => {
  noCredits = true;
  twoAccounts();
  await render();
  await click(buttonIn(row("claude"), "Add another account"));
  await settle();
  expect(shown("claude")).toContain("no credits");
  expect(shown("claude")).not.toContain("no plan");
  expect(shown("claude")).toContain("Billing");
  expect(shown("claude")).not.toMatch(/Claude Code|Try again/);
});

it("signs a member in with Claude in place, retries cleanly after a wrong code, and adds another account", async () => {
  role = "member";
  const calls: Call[] = [];
  await render(calls);
  await click(buttonIn(row("claude"), "Sign in"));
  for (let i = 0; i < 3; i++) await settle();
  expect(calls.find((c) => c.tool === "claude_signin")?.input).toEqual({});
  await code("claude", "wrong");
  // A plain reason, the hub's own words behind Details; the spent link and code field are dropped at once.
  expect(row("claude").textContent).toContain("Claude didn't take the code.");
  expect(row("claude").textContent).not.toContain("setup-token failed");
  expect(row("claude").querySelector("form[aria-label='Sign in']")).toBeNull();
  expect(buttonIn(row("claude"), "Sign in with Claude Code instead")).toBeDefined();
  await click(buttonIn(row("claude"), "Try again"));
  for (let i = 0; i < 3; i++) await settle();
  await code("claude", "right");
  expect(calls.filter((c) => c.tool === "claude_signin").map((c) => c.input)).toEqual([{}, { code: "wrong" }, {}, { code: "right" }]);
  // Signed in, the plan is tested at once, and the row shows the test error once (never duplicated).
  expect(calls.find((c) => c.tool === "claude_account_test")?.input).toEqual({ account: "mine" });
  expect(shown("claude")).toMatch(/^ClaudeSigned in/);
  expect(shown("claude")).toContain("Your Claude plan has reached its usage limit.");
  expect(row("claude").querySelectorAll("[role='alert']")).toHaveLength(1);
  // Their sign-in shows as their first account; Add another account connects a second one beside it.
  expect(row("claude").querySelector("[aria-label='Your Claude accounts']")?.textContent).toContain("Account 1");
  await click(buttonIn(row("claude"), "Add another account"));
  for (let i = 0; i < 3; i++) await settle();
  expect(calls.filter((c) => c.tool === "claude_signin").at(-1)?.input).toEqual({ add: true });
  expect(row("claude").querySelector("form[aria-label='Sign in']")).not.toBeNull();
});

it("rejects a malformed or refused Claude Code sign-in inline without saving, and clears a plan's single test alert on sign-out", async () => {
  const calls: Call[] = [];
  await render(calls);
  await click(buttonIn(row("claude"), "Sign in"));
  for (let i = 0; i < 3; i++) await settle();
  await code("claude", "wrong");
  await click(buttonIn(row("claude"), "Sign in with Claude Code instead"));
  const form = () => {
    const el = row("claude").querySelector<HTMLFormElement>("form[aria-label='Sign in with Claude Code']");
    if (el === null) throw new Error("no Claude Code form");
    return el;
  };
  const tokenInput = () => {
    const el = form().querySelector<HTMLInputElement>("input[aria-label='Code']");
    if (el === null) throw new Error("no code input");
    return el;
  };
  // An obviously malformed code is refused at once: form stays open with one inline error, nothing saved.
  type(tokenInput(), "not-a-valid-token");
  await click(buttonIn(form(), "Sign in"));
  for (let i = 0; i < 3; i++) await settle();
  expect(sealed).toEqual([]);
  expect(shown("claude")).not.toContain("Signed in");
  const formatAlerts = [...form().querySelectorAll("[role='alert']")].map((a) => a.textContent);
  expect(formatAlerts).toHaveLength(1);
  expect(formatAlerts[0]).toContain("sk-ant-oat");

  // A code shaped right but refused by Claude stays inline with the refusal, saving nothing.
  refuseToken = { code: "invalid", message: "Claude refused this code.", fix: "Sign in again for a new one." };
  type(tokenInput(), "sk-ant-oat01-expired-token");
  await click(buttonIn(form(), "Sign in"));
  for (let i = 0; i < 3; i++) await settle();
  expect(shown("claude")).not.toContain("Signed in");
  expect([...form().querySelectorAll("[role='alert']")].map((a) => a.textContent)).toEqual(["Claude refused this code. Sign in again for a new one."]);

  // A saved plan whose post-save test fails shows one alert at most, and signing out clears it.
  refuseToken = null;
  type(tokenInput(), "sk-ant-oat01-saved-token");
  await click(buttonIn(form(), "Sign in"));
  for (let i = 0; i < 4; i++) await settle();
  expect(shown("claude")).toMatch(/^ClaudeSigned in/);
  expect(row("claude").querySelectorAll("[role='alert']")).toHaveLength(1);
  await click(buttonIn(row("claude"), "Remove"));
  await click(buttonIn(document.querySelector<HTMLElement>("[role='alertdialog'], [role='dialog']") ?? document, "Remove"));
  for (let i = 0; i < 4; i++) await settle();
  expect(calls.some((c) => c.tool === "claude_subscription_remove")).toBe(true);
  expect(row("claude").querySelectorAll("[role='alert']")).toHaveLength(0);
});

const second = `${SAM.personId}.${"b".repeat(32)}`;
function twoAccounts(limitedUntil = new Date(Date.now() + 3600000).toISOString()) {
  const sealedOn = [{ machineId: "devbox", fingerprint: "ab12cd34" }];
  claude = {
    ...claude,
    me: {
      person: SAM,
      mayUseHubApi: false,
      runsOn: { kind: "account", account: { kind: "person", personId: SAM.personId, accountId: second } },
      subscription: { connectedAt: AT, sealedOn },
      accounts: [
        { account: { kind: "person", personId: SAM.personId }, connectedAt: AT, sealedOn, limitedUntil },
        { account: { kind: "person", personId: SAM.personId, accountId: second }, connectedAt: AT, sealedOn, room: 62 },
      ],
    },
  };
}

it("lists a person's Claude accounts with the room each has left, and removes just the one asked", async () => {
  const calls: Call[] = [];
  twoAccounts();
  await render(calls);
  const line = (n: number) => {
    const found = row("claude").querySelector<HTMLElement>(`[aria-label='Account ${String(n)}']`);
    if (!found) throw new Error("Account row missing");
    return found;
  };
  // Their existing sign-in is the first; each says how much it has left.
  expect(line(1).textContent).toContain("At its limit until");
  expect(line(2).textContent).toContain("62% left");
  await click(buttonIn(line(2), "Remove"));
  await click(buttonIn(document.querySelector<HTMLElement>("[role='alertdialog'], [role='dialog']") ?? document, "Remove"));
  for (let i = 0; i < 4; i++) await settle();
  expect(calls.find((c) => c.tool === "claude_subscription_remove")?.input).toEqual({ accountId: second });
  expect(row("claude").querySelector("[aria-label='Account 2']")).toBeNull();
  expect(line(1).textContent).toContain("At its limit until");
  await click(buttonIn(line(1), "Remove"));
  await click(buttonIn(document.querySelector<HTMLElement>("[role='alertdialog'], [role='dialog']") ?? document, "Remove"));
  expect(calls.filter((c) => c.tool === "claude_subscription_remove").at(-1)?.input).toEqual({ accountId: SAM.personId });
});

const topLine = () => dom.host.querySelector("[data-your-work]")?.textContent;
const KEYED = { sealedOn: [{ machineId: "devbox", fingerprint: "ab12cd34" }], updatedAt: AT };

it("tells a member the workspace's key pays for their work, with no warning on companies nobody connected", async () => {
  role = "member";
  people = 3;
  connected = ["claude"];
  refusedElsewhere = { signedIn: false };
  claude = { ...claude, leadsRunOn: { kind: "account", account: { kind: "hub" } }, hubApi: KEYED, me: { person: SAM, mayUseHubApi: true, runsOn: { kind: "account", account: { kind: "hub" } } } };
  await render();
  expect(topLine()).toBe("Your work runs on the workspace's Claude API key, so the workspace pays for it.");
  expect(dom.host.textContent).not.toContain("Your work on it waits.");
});

it("warns once, at the top, when the bots run on a company they have no way in to", async () => {
  role = "member";
  people = 3;
  connected = ["claude"];
  refusedElsewhere = { signedIn: false };
  claude = { ...claude, me: { person: SAM, mayUseHubApi: false, runsOn: { kind: "refused", message: "Your work on it waits.", fix: "Sign in." } } };
  await render();
  expect(topLine()).toBe("Your work is waiting: sign in to Claude below.");
  expect(dom.host.textContent).not.toContain("Your work on it waits.");
});

it("keeps a row's warning when their own sign-in there stopped working", async () => {
  role = "member";
  people = 3;
  connected = ["claude"];
  refusedElsewhere = { signedIn: true };
  await render();
  expect(row("openai").textContent).toContain("Your work on it waits.");
});

it.each([undefined, "The sign-in ended. Sign in again."])("says in each company's row that the person's own sign-in there ended: %s", async (error) => {
  role = "member";
  people = 3;
  ended = error;
  await render();
  for (const company of ["openai", "google", "xai"]) expect(row(company).textContent.includes("The sign-in ended.")).toBe(error !== undefined);
});

it("says each person's work waits for their own sign-in before the workspace's Claude key goes", async () => {
  people = 3;
  claude = { ...claude, hubApi: KEYED, me: { person: SAM, mayUseHubApi: true, runsOn: { kind: "account", account: { kind: "hub" } } } };
  await render();
  await pick(row("claude").querySelector<HTMLElement>("[aria-haspopup='menu']") as HTMLElement, "Remove the API key");
  expect(document.body.textContent).toContain("Each person's work on Claude then runs on their own Claude sign-in, and waits until they have one.");
});

it("says a failed API key test once per provider, never again in its hint, while keeping passing tests in the hint", async () => {
  const err = "This key is out of credit: Anthropic said “Credit balance is too low”.";
  const failedKey = { ...KEYED, lastTest: { at: AT, machineId: "devbox", ok: false, error: err } };
  claude = { ...claude, hubApi: failedKey };
  google = { ...google, teamKey: failedKey };
  openai = { ...openai, teamKey: failedKey };
  xai = { ...xai, teamKey: failedKey };
  await render();
  for (const company of ["claude", "google", "openai", "xai"]) {
    const text = row(company).textContent;
    expect(text.split(err).length - 1).toBe(1);
    const hint = row(company).querySelector("[data-hint]")?.textContent ?? "";
    expect(hint).toContain("Stored encrypted on devbox.");
    expect(hint).not.toContain("Failed on");
    expect(hint).not.toContain(err);
  }
  const passedKey = { ...KEYED, lastTest: { at: AT, machineId: "devbox", ok: true } };
  claude = { ...claude, hubApi: passedKey };
  dom.remount();
  await render();
  expect(row("claude").querySelector("[data-hint]")?.textContent).toContain("Worked on devbox");
});
