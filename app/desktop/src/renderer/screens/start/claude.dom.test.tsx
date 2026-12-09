// @vitest-environment happy-dom
// Get started's Claude step on the cloud: Sign in with Claude (Settings › AI's own control) on fleetd's computers once
// bought, after the checkout before that, and pasting a token as the fallback either way.
import { act } from "react";
import { expect, it, vi } from "vitest";
import { RUNNER_ID } from "../../../shared/providers";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { button, click, domRoot, fakeHub, LIVE, settle, type Call } from "../dom.test-util";
import { StartPage } from "./StartPage";
import { SAMPLES, type SampleName } from "./samples";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const dom = domRoot({
  before: () => vi.stubGlobal("fleetd", { platform: "linux", fixture: null, openExternal: () => undefined }),
  after: () => vi.unstubAllGlobals(),
});

const answer = (tool: string, input: unknown) => {
  const ok = (output: unknown) => Promise.resolve({ ok: true as const, output });
  if (tool === "hub_info") return ok({ version: "0.9.0", protocol: 1, busy: [], admin: true, me: { personId: "p_aaaaaaaa", name: "Sam", role: "owner", createdAt: "2026-12-09T10:00:00.000Z" } });
  if (tool === "claude_signin") return (input as { code?: string }).code === undefined ? ok({ loginUrl: "https://claude.ai/oauth/authorize?state=c1" }) : ok({ signedIn: true, me: {} });
  return Promise.resolve({ ok: false as const, error: { code: "not_found", message: `${tool} isn't faked` } });
};

const render = async (sample: SampleName, calls: Call[] = [], onModelLater?: () => void) => {
  const fake = fakeHub(answer, calls);
  await act(async () => {
    dom.root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(fake.hub)}>
          <StartPage view={SAMPLES[sample]} actions={{ onSkip: () => undefined, ...(onModelLater ? { onModelLater } : {}) }} />
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    fake.push(LIVE);
    await Promise.resolve();
  });
  await settle();
};

const type = (el: HTMLInputElement, value: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });

it("signs in with Claude on fleetd's computers once bought, the page's code finishing it", async () => {
  const calls: Call[] = [];
  await render("model-claude-signin", calls);
  expect(dom.host.querySelector("input[aria-label='Token']")).toBeNull();
  await click(button("Sign in with Claude"));
  for (let i = 0; i < 3; i++) await settle();
  const field = dom.host.querySelector<HTMLInputElement>("form[aria-label='Sign in'] input");
  if (field === null) throw new Error("no code field");
  type(field, "abc");
  await click(button("Connect"));
  for (let i = 0; i < 3; i++) await settle();
  expect(calls.filter((c) => c.tool === "claude_signin").map((c) => c.input)).toEqual([{ machineId: RUNNER_ID }, { code: "abc" }]);
});

it("before the checkout, signs in after it, and keeps pasting a token as the fallback", async () => {
  const later = vi.fn();
  await render("model", [], later);
  expect(dom.host.querySelector("input[aria-label='Token']")).toBeNull();
  await click(button("Sign in with Claude after you subscribe"));
  expect(later).toHaveBeenCalledOnce();
  await click(button("Paste a token instead"));
  expect(dom.host.querySelector("input[aria-label='Token']")).not.toBeNull();
  await click(button("Sign in with Claude instead"));
  expect(dom.host.querySelector("input[aria-label='Token']")).toBeNull();
});
