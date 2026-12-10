// @vitest-environment happy-dom
// Settings › AI's companies: three equal rows, each its name, how it is connected, and one control. An admin connects
// one with Connect's menu (your plan, or the workspace key, its form in place, sealed by main); once connected, the
// row's menu holds the rest (test, replace, the members' check, sign out, remove). A member has one way, their own
// plan: one button, never a greyed key.
import { act } from "react";
import { expect, it, vi } from "vitest";
import type { AntigravityStatusOutput, ClaudeAccountsGetOutput, OpenaiStatusOutput } from "../../../shared/contracts";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { click, domRoot, fakeHub, LIVE, settle, type Call } from "../dom.test-util";
import { AiPage } from "./Ai";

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
    me: { person: SAM, mayUseHubApi: false, runsOn: { kind: "machine_login" }, ...(provider === "openai" && openaiPlan !== undefined ? { subscription: { connectedAt: AT, sealedOn: [], plan: openaiPlan } } : {}) },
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
    case "gemini_key_remove": {
      const { teamKey: _gone, ...rest } = google;
      google = rest;
      return ok({ ok: true });
    }
    case "claude_signin": {
      const code = (input as { code?: string }).code;
      if (code === undefined) return ok({ loginUrl: "https://claude.ai/oauth/authorize?state=c1" });
      // A wrong code: Claude refuses it, and the sign-in waits on for the right one.
      if (code !== "right") return Promise.resolve({ ok: false as const, error: { code: "failed", message: "claude setup-token failed: OAuth error: Invalid code" } });
      claude = { ...claude, me: { ...claude.me, person: SAM, mayUseHubApi: false, runsOn: { kind: "account", account: { kind: "person", personId: SAM.personId } }, subscription: { connectedAt: AT, sealedOn: [], signedIn: true } } };
      return ok({ signedIn: true, me: claude.me });
    }
    case "claude_subscription_remove": {
      if (claude.me !== undefined) {
        const { subscription: _gone, ...rest } = claude.me;
        claude = { ...claude, me: { ...rest, runsOn: { kind: "machine_login" } } };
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

const render = async (calls: Call[] = []) => {
  const fake = fakeHub(answer, calls);
  await act(async () => {
    dom.root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(fake.hub)}>
          <AiPage />
        </DataProvider>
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

it("shows the three companies as equals, each with Connect for an admin and no words under it", async () => {
  await render();
  expect(["claude", "google", "openai"].map(shown)).toEqual(["ClaudeConnect", "Google AntigravityConnect", "OpenAIConnect"]);
  expect(dom.host.querySelector("[data-screen='settings.ai'] h1, [data-screen='settings.ai'] [data-page-title]")?.textContent ?? "AI").toBe("AI");
});

it("adds Google's workspace key in place, sealed by main, then reads it as connected and removes it from the menu", async () => {
  const calls: Call[] = [];
  await render(calls);
  await pick(buttonIn(row("google"), "Connect"), "Add a workspace key…");
  const field = row("google").querySelector<HTMLInputElement>("input[aria-label='Google Antigravity API key']");
  if (field === null) throw new Error("no key field");
  type(field, "AIzaSy-team");
  await click(buttonIn(row("google"), "Save"));
  for (let i = 0; i < 3; i++) await settle();
  expect(sealed).toEqual([{ account: "gemini", key: "AIzaSy-team", boxes: [] }]);
  expect(shown("google")).toBe("Google AntigravityWorkspace key");
  await pick(buttonIn(row("google"), "Google Antigravity's menu"), "Remove the workspace key");
  await click(buttonIn(document.body, "Remove"));
  for (let i = 0; i < 3; i++) await settle();
  expect(calls.some((c) => c.tool === "gemini_key_remove")).toBe(true);
  expect(shown("google")).toBe("Google AntigravityConnect");
});

it("offers one Google sign-in for every place work runs, never one per machine", async () => {
  // The person signed out of their own plan; devbox and fleetd's computers each hold a machine's own sign-in, and the
  // workspace has its key: the menu still has a single Sign in with Google.
  google = { machines: [{ machineId: "devbox", checked: true, signedIn: "Google AI Pro" }, { machineId: "runner", checked: true }], keyIn: [], teamKey: { sealedOn: [{ machineId: "devbox", fingerprint: "ab12cd34" }], updatedAt: AT } };
  await render();
  await act(async () => {
    buttonIn(row("google"), "Google Antigravity's menu").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await Promise.resolve();
  });
  await settle();
  const items = [...document.querySelectorAll<HTMLElement>("[role='menuitem'], [role='menuitemcheckbox']")].map((i) => i.textContent.trim());
  expect(items.filter((i) => i.startsWith("Sign in"))).toEqual(["Sign in with Google"]);
});

it("turns members' use of the workspace keys off from a keyed row's menu", async () => {
  claude = { ...claude, hubApi: { sealedOn: [{ machineId: "devbox", fingerprint: "ab12cd34" }], updatedAt: AT } };
  const calls: Call[] = [];
  await render(calls);
  expect(shown("claude")).toBe("ClaudeWorkspace key");
  await pick(buttonIn(row("claude"), "Claude's menu"), "Members can use workspace keys");
  expect(calls.find((c) => c.tool === "claude_settings_set")?.input).toEqual({ membersUseHubApi: false });
});

it("gives a member one way in, their own plan: Sign in with ChatGPT runs the sign-in in place", async () => {
  role = "member";
  const calls: Call[] = [];
  await render(calls);
  expect(shown("openai")).toBe("OpenAISign in with ChatGPT");
  expect(dom.host.textContent).not.toContain("Add a workspace key");
  await click(buttonIn(row("openai"), "Sign in with ChatGPT"));
  for (let i = 0; i < 3; i++) await settle();
  expect(calls.find((c) => c.tool === "model_signin")?.input).toEqual({ provider: "openai" });
  const field = row("openai").querySelector<HTMLInputElement>("form[aria-label='Sign in'] input");
  if (field === null) throw new Error("no code field");
  type(field, "http://localhost:1455/auth/callback?code=abc");
  await click(buttonIn(row("openai"), "Connect"));
  for (let i = 0; i < 3; i++) await settle();
  expect(calls.filter((c) => c.tool === "model_signin").map((c) => c.input)).toEqual([{ provider: "openai" }, { provider: "openai", code: "http://localhost:1455/auth/callback?code=abc" }]);
  expect(shown("openai")).toBe("OpenAIYour plan");
  // Signed in, the row's control is its menu (sign out lives there).
  expect(buttonIn(row("openai"), "OpenAI's menu")).toBeDefined();
});

it("signs a member in with Claude in place, retries cleanly after a wrong code, and keeps pasting a token in the menu", async () => {
  role = "member";
  const calls: Call[] = [];
  await render(calls);
  await pick(buttonIn(row("claude"), "Connect"), "Sign in with Claude");
  for (let i = 0; i < 3; i++) await settle();
  expect(calls.find((c) => c.tool === "claude_signin")?.input).toEqual({});
  const code = async (value: string) => {
    const field = row("claude").querySelector<HTMLInputElement>("form[aria-label='Sign in'] input");
    if (field === null) throw new Error("no code field");
    type(field, value);
    await click(buttonIn(row("claude"), "Connect"));
    for (let i = 0; i < 3; i++) await settle();
  };
  await code("wrong");
  expect(row("claude").textContent).toContain("Invalid code");
  // The spent sign-in link and code field are dropped at once, offering Try again and Paste a token instead.
  expect(row("claude").querySelector("form[aria-label='Sign in']")).toBeNull();
  expect(buttonIn(row("claude"), "Paste a token instead")).toBeDefined();
  await click(buttonIn(row("claude"), "Try again"));
  for (let i = 0; i < 3; i++) await settle();
  await code("right");
  expect(calls.filter((c) => c.tool === "claude_signin").map((c) => c.input)).toEqual([{}, { code: "wrong" }, {}, { code: "right" }]);
  // Signed in, the plan is tested at once, and the row shows the test error once (never duplicated).
  expect(calls.find((c) => c.tool === "claude_account_test")?.input).toEqual({ account: "mine" });
  expect(shown("claude")).toMatch(/^ClaudeYour plan/);
  expect(shown("claude")).toContain("Your Claude plan has reached its usage limit.");
  expect(row("claude").querySelectorAll("[role='alert']")).toHaveLength(1);
  await pick(buttonIn(row("claude"), "Claude's menu"), "Paste a token…");
  expect(row("claude").querySelector("form[aria-label='Your Claude plan']")).not.toBeNull();
});

it("rejects a malformed or refused pasted Claude token inline without saving, and clears a plan's single test alert on sign-out", async () => {
  const calls: Call[] = [];
  await render(calls);
  await pick(buttonIn(row("claude"), "Connect"), "Paste a token…");
  const tokenInput = () => {
    const el = row("claude").querySelector<HTMLInputElement>("form[aria-label='Your Claude plan'] input[aria-label='Token']");
    if (el === null) throw new Error("no token input");
    return el;
  };
  // An obviously malformed token is refused at once: form stays open with one inline error, nothing saved.
  type(tokenInput(), "not-a-valid-token");
  await click(buttonIn(row("claude"), "Connect"));
  for (let i = 0; i < 3; i++) await settle();
  expect(sealed).toEqual([]);
  expect(row("claude").querySelector("form[aria-label='Your Claude plan']")).not.toBeNull();
  expect(shown("claude")).not.toContain("Your plan");
  const formatAlerts = [...row("claude").querySelectorAll("[role='alert']")].map((a) => a.textContent);
  expect(formatAlerts).toHaveLength(1);
  expect(formatAlerts[0]).toContain("sk-ant-oat");
  expect(formatAlerts[0]).not.toContain("setup-token");

  // A token shaped right but refused by Claude stays inline with the refusal, saving nothing.
  refuseToken = { code: "invalid", message: "Claude refused this token.", fix: "Sign in with Claude again, or paste a new token." };
  type(tokenInput(), "sk-ant-oat01-expired-token");
  await click(buttonIn(row("claude"), "Connect"));
  for (let i = 0; i < 3; i++) await settle();
  expect(row("claude").querySelector("form[aria-label='Your Claude plan']")).not.toBeNull();
  expect(shown("claude")).not.toContain("Your plan");
  const refusedAlerts = [...row("claude").querySelectorAll("[role='alert']")].map((a) => a.textContent);
  expect(refusedAlerts).toEqual(["Claude refused this token. Sign in with Claude again, or paste a new token."]);

  // A saved plan whose post-save test fails shows one alert at most, and signing out clears it.
  refuseToken = null;
  type(tokenInput(), "sk-ant-oat01-saved-token");
  await click(buttonIn(row("claude"), "Connect"));
  for (let i = 0; i < 4; i++) await settle();
  expect(shown("claude")).toMatch(/^ClaudeYour plan/);
  expect(row("claude").querySelectorAll("[role='alert']")).toHaveLength(1);
  await pick(buttonIn(row("claude"), "Claude's menu"), "Sign out of your plan");
  await click(buttonIn(document.body, "Sign out"));
  for (let i = 0; i < 4; i++) await settle();
  expect(calls.some((c) => c.tool === "claude_subscription_remove")).toBe(true);
  expect(row("claude").querySelectorAll("[role='alert']")).toHaveLength(0);
});

it("drops the spent Claude sign-in link and code field on any code failure, offering Try again and Paste a token instead", async () => {
  await render();
  await pick(buttonIn(row("claude"), "Connect"), "Sign in with Claude");
  for (let i = 0; i < 3; i++) await settle();
  const field = row("claude").querySelector<HTMLInputElement>("form[aria-label='Sign in'] input");
  if (field === null) throw new Error("no code field");
  type(field, "not-a-valid-code");
  await click(buttonIn(row("claude"), "Connect"));
  for (let i = 0; i < 3; i++) await settle();
  expect(row("claude").querySelector("form[aria-label='Sign in']")).toBeNull();
  expect(row("claude").textContent).toContain("Invalid code");
  expect(buttonIn(row("claude"), "Try again")).toBeDefined();
  await click(buttonIn(row("claude"), "Paste a token instead"));
  expect(row("claude").querySelector("form[aria-label='Your Claude plan']")).not.toBeNull();
});
