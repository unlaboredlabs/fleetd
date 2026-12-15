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
let openai: OpenaiStatusOutput;
let openaiPlan: string | undefined;
let noCredits: boolean;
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
    openaiPlan = undefined;
    noCredits = false;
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
    me: { person: SAM, mayUseHubApi: false, runsOn: { kind: "machine_login" }, ...(provider === "openai" && openaiPlan !== undefined ? {
      subscription: { connectedAt: AT, sealedOn: [], plan: openaiPlan },
      accounts: [{ account: { kind: "person", personId: SAM.personId }, connectedAt: AT, sealedOn: [], plan: openaiPlan, room: 81 }],
    } : {}) },
  });
  switch (tool) {
    case "hub_info":
      return ok({ version: "0.9.0", protocol: 1, busy: [], admin: role === "owner", me: { ...SAM, role, createdAt: AT } });
    case "claude_accounts_get":
      return ok(claude);
    case "antigravity_status":
      return ok(google);
    case "openai_status":
      return ok(openai);
    case "model_accounts_get":
      return ok(plan((input as { provider: string }).provider));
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
        code: "failed", reason: "claude_signin_needs_credits", message: "This workspace has no plan or credits for fleetd's computers, so sign in with Claude Code instead.",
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

const render = async (calls: Call[] = [], page = <AiPage />) => {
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
    fake.push(LIVE);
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

it("shows the three companies as equals, each with Sign in and a quiet Use an API key for an admin, no words under it", async () => {
  await render();
  expect(["claude", "google", "openai"].map(shown)).toEqual(["ClaudeUse an API keySign in", "Google AntigravityUse an API keySign in", "OpenAIUse an API keySign in"]);
  expect(dom.host.querySelector("[aria-haspopup='menu']")).toBeNull();
  expect(dom.host.querySelector("[data-screen='settings.ai'] h1, [data-screen='settings.ai'] [data-page-title]")?.textContent).toBe("AI & models");
  expect(dom.host.querySelector('section[aria-label="Providers"] [data-company="claude"]')).not.toBeNull();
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

it("offers one Google sign-in for every place work runs, never one per machine", async () => {
  // The person signed out of their own plan; devbox and another machine each hold a machine's own sign-in, and the
  // workspace has its key: the row still has a single Sign in.
  google = { machines: [{ machineId: "devbox", checked: true, signedIn: "Google AI Pro" }, { machineId: "runner", checked: true }], keyIn: [], teamKey: { sealedOn: [{ machineId: "devbox", fingerprint: "ab12cd34" }], updatedAt: AT } };
  await render();
  expect([...row("google").querySelectorAll("button")].filter((b) => b.textContent.trim().startsWith("Sign in"))).toHaveLength(1);
  await act(async () => {
    buttonIn(row("google"), "Google Antigravity's menu").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await Promise.resolve();
  });
  await settle();
  const items = [...document.querySelectorAll<HTMLElement>("[role='menuitem'], [role='menuitemcheckbox']")].map((i) => i.textContent.trim());
  expect(items.filter((i) => i.startsWith("Sign in"))).toEqual([]);
});

it("marks a key that works with a quiet ✓ beside its words, the test's words on its hover, and no line under the row", async () => {
  geminiWorks = true;
  await render();
  await click(buttonIn(row("google"), "Use an API key"));
  const field = row("google").querySelector<HTMLInputElement>("input[aria-label='Google Antigravity API key']");
  if (field === null) throw new Error("no key field");
  type(field, "AIzaSy-team");
  await click(buttonIn(row("google"), "Save"));
  for (let i = 0; i < 3; i++) await settle();
  expect(row("google").querySelector("[role='img'][aria-label='Works']")).not.toBeNull();
  expect(row("google").querySelector("[role='status']")).toBeNull();
  // The test's words are the row's hover alone (its screen-reader hint), never a line of their own under it.
  const seen = [...row("google").querySelectorAll("span, p, div")].filter((e) => e.closest("[data-hint]") === null && e.children.length === 0);
  expect(seen.some((e) => e.textContent.includes("Worked on"))).toBe(false);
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

it("Account shows only personal plans and never tries to add on a single-account hub", async () => {
  const calls: Call[] = [];
  claude = { ...claude, me: { person: SAM, mayUseHubApi: false, runsOn: { kind: "machine_login" }, subscription: { connectedAt: AT, sealedOn: [] } } };
  openaiPlan = "ChatGPT Plus";
  await render(calls, <PersonalPlans />);
  expect(dom.host.textContent).not.toContain("API key");
  expect(shown("claude")).toContain("Usage not reported");
  expect(shown("claude")).not.toContain("Add another account");
  expect(shown("openai")).toContain("81% left");
  expect(shown("openai")).toContain("Add another account");
  await click(buttonIn(row("google"), "Sign in"));
  await settle();
  expect(calls.find((call) => call.tool === "model_signin")?.input).toEqual({ provider: "google" });
});

it("gives a member one way in, their own plan: Sign in runs ChatGPT's sign-in in place", async () => {
  role = "member";
  const calls: Call[] = [];
  await render(calls);
  expect(shown("openai")).toBe("OpenAISign in");
  expect(dom.host.textContent).not.toContain("API key");
  await click(buttonIn(row("openai"), "Sign in"));
  for (let i = 0; i < 3; i++) await settle();
  expect(calls.find((c) => c.tool === "model_signin")?.input).toEqual({ provider: "openai" });
  const field = row("openai").querySelector<HTMLInputElement>("form[aria-label='Sign in'] input");
  if (field === null) throw new Error("no code field");
  type(field, "http://localhost:1455/auth/callback?code=abc");
  await click(buttonIn(row("openai").querySelector("form[aria-label='Sign in']") ?? row("openai"), "Sign in"));
  for (let i = 0; i < 3; i++) await settle();
  expect(calls.filter((c) => c.tool === "model_signin").map((c) => c.input)).toEqual([{ provider: "openai" }, { provider: "openai", code: "http://localhost:1455/auth/callback?code=abc" }]);
  expect(shown("openai")).toContain("81% left");
  await click(buttonIn(row("openai"), "Add another account"));
  await settle();
  expect(calls.filter((c) => c.tool === "model_signin").at(-1)?.input).toEqual({ provider: "openai", add: true });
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
  expect(shown("claude")).toContain("This workspace has no plan or credits for fleetd's computers, so sign in with Claude Code instead.");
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
  expect(shown("claude")).toContain("no plan or credits");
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

function keepSecond(room: number) {
  const entry = claude.me?.accounts?.[1];
  if (!claude.me || !entry) throw new Error("Second account missing");
  claude = { ...claude, me: { ...claude.me, accounts: [{ ...entry, room }] } };
}

const refreshAccounts = async () => {
  await act(() => new Promise((resolve) => setTimeout(resolve, 150)));
  await settle();
};

it("dismisses a stale confirmation when another client removes the legacy account", async () => {
  twoAccounts();
  const fake = await render([], <PersonalPlans />);
  await click(buttonIn(row("claude"), "Remove"));
  const dialog = () => document.querySelector("[role='alertdialog'], [role='dialog']");
  expect(dialog()).not.toBeNull();
  keepSecond(62);
  act(() => fake.push({ t: "event", event: { seq: 2, at: AT, type: "people.changed", summary: "" } }));
  await refreshAccounts();
  expect(shown("claude")).toContain("62% left");
  expect(dialog()).toBeNull();
});

it("refreshes the open account lists after usage resumes", async () => {
  twoAccounts();
  const calls: Call[] = [];
  const fake = await render(calls, <PersonalPlans />);
  const reads = () => calls.filter(({ tool }) => tool === "model_accounts_get").length;
  const before = reads();
  keepSecond(95);
  act(() => fake.push({ t: "event", event: { seq: 2, at: AT, type: "usage.resumed", summary: "" } }));
  await refreshAccounts();
  expect(shown("claude")).toContain("95% left");
  expect(reads()).toBeGreaterThan(before);
});

it("reads the accounts again at the first reset without a usage event", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  try {
    twoAccounts(new Date(Date.now() + 10_000).toISOString());
    await render([], <PersonalPlans />);
    expect(shown("claude")).toContain("At its limit until");
    keepSecond(93);
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    await settle();
    expect(shown("claude")).toContain("93% left");
  } finally {
    vi.useRealTimers();
  }
});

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
