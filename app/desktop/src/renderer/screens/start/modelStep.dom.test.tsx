// @vitest-environment happy-dom
// Get started's Connect a model: Settings › AI's own company rows, each with Sign in for the person's own plan (Claude,
// Google, ChatGPT) and a quiet Use an API key for the workspace's, never a menu to decode or a token up front. On the cloud before the
// checkout a plan's sign-in has nowhere to run, so it goes on to Start and comes after the subscription.
import { act } from "react";
import { expect, it, vi } from "vitest";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { click, domRoot, fakeHub, LIVE, settle, type Call } from "../dom.test-util";
import { StartPage, type StartActions } from "./StartPage";
import { SAMPLES, type SampleName } from "./samples";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const AT = "2026-12-09T10:00:00.000Z";
const SAM = { personId: "p_aaaaaaaa", name: "Sam" };
const NOBODY = { person: SAM, mayUseHubApi: false, runsOn: { kind: "machine_login" } };

const dom = domRoot({
  before: () => vi.stubGlobal("fleetd", { platform: "linux", fixture: null, openExternal: () => undefined }),
  after: () => vi.unstubAllGlobals(),
});

/** A cloud owner's workspace with nothing connected yet. */
const answer = (tool: string, input: unknown) => {
  const ok = (output: unknown) => Promise.resolve({ ok: true as const, output });
  switch (tool) {
    case "hub_info":
      return ok({ version: "0.9.0", protocol: 1, busy: [], admin: true, me: { ...SAM, role: "owner", createdAt: AT } });
    case "claude_accounts_get":
      return ok({ leadsRunOn: { kind: "machine_login" }, settings: { membersUseHubApi: true }, me: NOBODY, people: [] });
    case "model_accounts_get":
      return ok({ provider: (input as { provider: string }).provider, leadsRunOn: { kind: "machine_login" }, settings: { membersUseHubApi: true }, me: NOBODY });
    case "antigravity_status":
      return ok({ machines: [], keyIn: [] });
    case "ai_models_get":
      return ok({ companies: [] });
    case "xai_status":
    case "openai_status":
      return ok({ keyIn: [] });
    case "usage_status":
      return ok({ machines: [] });
    case "claude_signin":
      return ok({ loginUrl: "https://claude.ai/oauth/authorize?state=c1" });
    default:
      return Promise.resolve({ ok: false as const, error: { code: "not_found", message: `${tool} isn't faked` } });
  }
};

const render = async (sample: SampleName, calls: Call[] = [], actions: Partial<StartActions> = {}) => {
  const fake = fakeHub(answer, calls);
  await act(async () => {
    dom.root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(fake.hub)}>
          <StartPage view={SAMPLES[sample]} actions={{ onSkip: () => undefined, ...actions }} />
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
};

const row = (company: string): HTMLElement => {
  const r = dom.host.querySelector<HTMLElement>(`[data-company='${company}']`);
  if (r === null) throw new Error(`no ${company} row`);
  return r;
};
/** A row's controls at rest, in order: their words, or an icon's name. */
const controls = (company: string) => [...row(company).querySelectorAll("button")].map((b) => b.textContent.trim() || b.getAttribute("aria-label"));
const press = (company: string, text: string): HTMLButtonElement => {
  const b = [...row(company).querySelectorAll("button")].find((x) => x.textContent.trim() === text);
  if (b === undefined) throw new Error(`no ${text} on ${company}`);
  return b;
};

it("before the checkout, a plan's sign-in comes after it: Sign in goes on to Start and starts none now", async () => {
  const calls: Call[] = [];
  const later = vi.fn();
  await render("model", calls, { onModelLater: later });
  // Four equal rows, OpenAI's by the name people know it by.
  for (const company of ["claude", "openai", "google", "xai"]) expect(controls(company).at(-1)).toBe("Sign in");
  expect(row("openai").textContent).toContain("OpenAI (ChatGPT)");
  await click(press("xai", "Sign in"));
  expect(later).toHaveBeenCalledWith("xai");
  expect(calls.some((c) => c.tool === "model_signin")).toBe(false);
  expect(controls("claude")).toEqual(["Use an API key", "Sign in"]);
  await click(press("claude", "Sign in"));
  for (let i = 0; i < 3; i++) await settle();
  expect(later).toHaveBeenCalledWith("claude");
  expect(calls.some((c) => c.tool === "claude_signin")).toBe(false);
});

it("numbers the two steps alone: what starts the bot is no step, never ticked before anything started", async () => {
  // A workspace `fleetd init` gave a bot, with no model yet: its start read as done.
  await act(async () => {
    dom.root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(fakeHub(answer, []).hub)}>
          <StartPage view={{ ...SAMPLES["self-model"], start: { at: "made" } } as never} actions={{}} />
        </DataProvider>
      </UiProvider>,
    );
    await settle();
  });
  expect([...dom.host.querySelectorAll("[data-step]")].map((e) => e.getAttribute("data-step"))).toEqual(["repo", "model"]);
  expect(dom.host.querySelectorAll("li svg.lucide-check").length).toBeLessThanOrEqual(1);
});

it("shows Start under both steps once they are done, with no step of its own", async () => {
  await render("start");
  expect(dom.host.querySelectorAll("li[data-step]")).toHaveLength(2);
  expect([...dom.host.querySelectorAll("section[aria-label='Start your bot'] button")].some((b) => /start/i.test(b.textContent))).toBe(true);
});
