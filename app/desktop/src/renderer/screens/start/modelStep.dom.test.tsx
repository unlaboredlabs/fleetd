// @vitest-environment happy-dom
// Get started's Connect a model: Settings › AI's own company rows, each with Connect, which signs in with the person's
// plan (Claude, Google, ChatGPT) or adds the workspace's key, never a token to paste up front. On the cloud before the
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
const connect = (company: string): HTMLButtonElement => {
  const b = [...row(company).querySelectorAll("button")].find((x) => x.textContent.trim() === "Connect");
  if (b === undefined) throw new Error(`no Connect on ${company}`);
  return b;
};
/** A row's Connect menu, opened (Radix opens on pointerdown): its items' words. */
const ways = async (company: string): Promise<HTMLElement[]> => {
  await act(async () => {
    connect(company).dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await Promise.resolve();
  });
  await settle();
  return [...document.querySelectorAll<HTMLElement>("[role='menuitem']")];
};
const words = (items: HTMLElement[]) => items.map((i) => i.textContent.trim());
const close = () =>
  act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await Promise.resolve();
  });

it("offers each company's own sign-in and the workspace key, no token up front, and signs in with Claude in place", async () => {
  const calls: Call[] = [];
  await render("model-paid", calls);
  expect(dom.host.querySelector("input[aria-label='Token']")).toBeNull();
  expect(dom.host.textContent).not.toContain("Continue");
  expect(words(await ways("google"))).toEqual(["Sign in with Google", "Add a workspace key…"]);
  await close();
  expect(words(await ways("openai"))).toEqual(["Sign in with ChatGPT", "Add a workspace key…"]);
  await close();
  const claude = await ways("claude");
  expect(words(claude)).toEqual(["Sign in with Claude", "Paste a token…", "Add a workspace key…"]);
  const signIn = claude[0];
  if (signIn === undefined) throw new Error("no sign-in");
  await click(signIn);
  for (let i = 0; i < 3; i++) await settle();
  expect(calls.find((c) => c.tool === "claude_signin")?.input).toEqual({});
});

it("before the checkout, a plan's sign-in comes after it: picking it goes on to Start and starts none now", async () => {
  const calls: Call[] = [];
  const later = vi.fn();
  await render("model", calls, { onModelLater: later });
  const items = await ways("claude");
  expect(words(items)).toEqual(["Sign in with Claude after you subscribe", "Paste a token…", "Add a workspace key…"]);
  const signIn = items[0];
  if (signIn === undefined) throw new Error("no sign-in");
  await click(signIn);
  for (let i = 0; i < 3; i++) await settle();
  expect(later).toHaveBeenCalledWith("claude");
  expect(calls.some((c) => c.tool === "claude_signin")).toBe(false);
});

it("goes on with the company connected, even when another was picked", async () => {
  const use = vi.fn();
  await render("self-model-connected", [], { onModelUse: use });
  const go = [...dom.host.querySelectorAll("button")].find((b) => b.textContent.trim() === "Continue");
  if (go === undefined) throw new Error("no Continue");
  await click(go);
  expect(use).toHaveBeenCalledWith("claude");
});
