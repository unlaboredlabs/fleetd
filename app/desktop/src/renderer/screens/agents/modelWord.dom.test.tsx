// @vitest-environment happy-dom
// An agent row says what it thinks with: its model's short name from the hub; from a hub before model picks, its
// recorded profile, never today’s default.
import { act } from "react";
import { expect, it, vi } from "vitest";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { domRoot, fakeHub, LIVE, settle, type Call } from "../dom.test-util";
import { ComputerSize, ProfilePill } from "./parts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const dom = domRoot({});

const answer = (tool: string) => {
  const ok = (output: unknown) => Promise.resolve({ ok: true as const, output });
  if (tool === "profiles_list") return ok({ profiles: [{ name: "medium", default: true }], models: [] });
  return Promise.resolve({ ok: false as const, error: { code: "not_found", message: `${tool} isn't faked` } });
};

const render = async (props: { role?: "reviewer" | "lead"; profile?: string; modelName?: string; model?: string; effort?: string; size?: "8/16"; threadRef?: { machineId: string; threadId: string } }, calls: Call[] = []) => {
  const fake = fakeHub(answer, calls);
  await act(async () => {
    dom.root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(fake.hub)}>
          <ProfilePill role="implementer" {...props} />
          <ComputerSize size={props.size} />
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
  for (let i = 0; i < 3; i++) await settle();
};

it("shows the model's short name, with no profiles read", async () => {
  const calls: Call[] = [];
  await render({ profile: "high", modelName: "Opus 5.5 Fast", effort: "high" }, calls);
  expect(dom.host.textContent).toBe("Opus 5.5 Fast · high");
  expect(calls.some((c) => c.tool === "profiles_list")).toBe(false);
});

it("shows the recorded hosted computer size", async () => {
  await render({ modelName: "Opus 5.5", effort: "high", size: "8/16" });
  expect(dom.host.textContent).toContain("8 CPU · 16 GB");
});

it("from an older hub, shows its profile", async () => {
  await render({ profile: "high" });
  expect(dom.host.textContent).toBe("high");
});

it("does not read today's default when no profile was recorded", async () => {
  const calls: Call[] = [];
  await render({}, calls);
  expect(dom.host.textContent).toBe("");
  expect(calls.some((c) => c.tool === "profiles_list")).toBe(false);
});

it("only identifies a reviewer by a recorded run", async () => {
  await render({ role: "reviewer", profile: "renamed", modelName: "Today's default" });
  expect(dom.host.textContent).toBe("Model not recorded");
  await render({ role: "reviewer", model: "claude-opus-5-5", modelName: "Opus 5.5", effort: "high" });
  expect(dom.host.textContent).toBe("Opus 5.5 · high");
});

it("shows the level beside the model on every role's row, as a reviewer's, and says when none was recorded", async () => {
  await render({ model: "claude-opus-5-5", modelName: "Opus 5.5", effort: "medium" });
  expect(dom.host.textContent).toBe("Opus 5.5 · medium");
  await render({ role: "lead", model: "gpt-6.3-astra", modelName: "GPT-6.3 Astra", effort: "xhigh" });
  expect(dom.host.textContent).toBe("GPT-6.3 Astra · xhigh");
  await render({ model: "gpt-6.3-astra", modelName: "GPT-6.3 Astra" });
  expect(dom.host.textContent).toBe("GPT-6.3 Astra · level not recorded");
  await render({ role: "reviewer", model: "claude-opus-5-5", modelName: "Opus 5.5" });
  expect(dom.host.textContent).toBe("Opus 5.5 · level not recorded");
});

it("shows no level for a model that takes none, and the level a model runs a missing one at", async () => {
  await render({ model: "claude-haiku-4-5-20251001", modelName: "Haiku 4.5", effort: "high" });
  expect(dom.host.textContent).toBe("Haiku 4.5");
  await render({ model: "claude-sonnet-4-6", modelName: "Sonnet 4.6", effort: "xhigh" });
  expect(dom.host.textContent).toBe("Sonnet 4.6 · high");
  await render({ role: "reviewer", model: "claude-haiku-4-5-20251001", modelName: "Haiku 4.5" });
  expect(dom.host.textContent).toBe("Haiku 4.5");
});

it("says a launched agent's model wasn't recorded rather than show its profile", async () => {
  await render({ profile: "high", threadRef: { machineId: "devbox", threadId: "t1" } });
  expect(dom.host.textContent).toBe("Model not recorded");
});

it("shows a launched agent's recorded model id and level from a hub before model names", async () => {
  await render({ profile: "high", model: "claude-opus-5-5", effort: "medium", threadRef: { machineId: "devbox", threadId: "t1" } });
  expect(dom.host.textContent).toBe("claude-opus-5-5 · medium");
});
