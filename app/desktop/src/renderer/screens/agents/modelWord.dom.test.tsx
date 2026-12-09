// @vitest-environment happy-dom
// An agent row says what it thinks with: its model's short name from the hub; from a hub before model picks, its
// profile, else the workspace's default profile.
import { act } from "react";
import { expect, it, vi } from "vitest";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { domRoot, fakeHub, LIVE, settle, type Call } from "../dom.test-util";
import { ProfilePill } from "./parts";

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

const render = async (props: { profile?: string; modelName?: string }, calls: Call[] = []) => {
  const fake = fakeHub(answer, calls);
  await act(async () => {
    dom.root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(fake.hub)}>
          <ProfilePill role="implementer" profile={props.profile} modelName={props.modelName} />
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
  await render({ profile: "high", modelName: "Opus 5.5 Fast" }, calls);
  expect(dom.host.textContent).toBe("Opus 5.5 Fast");
  expect(calls.some((c) => c.tool === "profiles_list")).toBe(false);
});

it("from an older hub, shows its profile", async () => {
  await render({ profile: "high" });
  expect(dom.host.textContent).toBe("high");
});

it("from an older hub with no profile recorded, shows the workspace's default", async () => {
  await render({});
  expect(dom.host.textContent).toBe("medium");
});
