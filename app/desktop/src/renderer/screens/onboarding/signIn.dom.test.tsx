// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CloudState, FinishOutcome, SignInOutcome } from "../../../shared/cloud";
import type { HubFrame } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { resetCloud } from "./cloud";
import { OnboardingScreen } from "./OnboardingScreen";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { cloud } = vi.hoisted(() => {
  const cloud = {
    available: true,
    arrive: (_out: SignInOutcome): void => undefined,
    state: vi.fn((): Promise<CloudState> => Promise.resolve({ available: cloud.available, email: null, domain: "fleetd.dev" })),
    signIn: vi.fn(() => new Promise<SignInOutcome>((resolve) => (cloud.arrive = resolve))),
    finish: vi.fn((_join: number[]): Promise<FinishOutcome> => Promise.resolve({ ok: true, email: "sam@example.com", teams: [] })),
    notMe: vi.fn(() => Promise.resolve()),
    cancel: vi.fn(() => {
      cloud.arrive({ ok: false, cancelled: true });
      return Promise.resolve();
    }),
    reopen: vi.fn(() => Promise.resolve()),
    link: vi.fn(() => Promise.resolve(null)),
    signOut: vi.fn(() => Promise.resolve({})),
    connectComputer: vi.fn(() => Promise.resolve({ ok: true, terminal: "a terminal" })),
  };
  vi.stubGlobal("fleetd", {
    platform: "linux",
    fixture: null,
    app: { presence: () => Promise.resolve(true), linkHandler: () => Promise.resolve(null) },
    hub: { forget: () => Promise.resolve() },
    hubs: { update: () => Promise.resolve({ ok: true }) },
    pair: {
      start: () => Promise.resolve({ appPair: null, problem: null, probe: { answers: false, hub: "http://127.0.0.1:4790" } }),
      store: () => Promise.resolve(null),
      probe: (hub: string) => Promise.resolve({ answers: false, hub }),
      setup: () => Promise.resolve({ ok: true, terminal: "a terminal" }),
    },
    cloud,
    macSetup: { open: vi.fn(() => Promise.resolve()) },
  });
  return { cloud };
});

let host: HTMLDivElement;
let root: Root;
let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
const calls: Array<{ tool: string; input: unknown }> = [];

const mount = async (screen: React.ReactNode, first: HubFrame) => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const hub: HubApi = {
    call: (tool, input) => {
      calls.push({ tool, input });
      return Promise.resolve({
        ok: true,
        output: tool === "machine_join" ? { hubUrl: "https://acme.fleetd.dev", code: "fje_x", expiresAt: "2099-01-01T00:00:00Z", line: "curl -fsSL https://fleetd.sh | sh -s -- --join https://acme.fleetd.dev --code fje_x" } : {},
      });
    },
    subscribe: (l) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  act(() => {
    root.render(
      <DataProvider layer={createDataLayer(hub)}>
        <UiProvider>{screen}</UiProvider>
      </DataProvider>,
    );
  });
  await act(async () => {
    send(first);
    await new Promise((r) => setTimeout(r, 0));
  });
  await settle();
};

beforeEach(() => {
  resetCloud();
  cloud.available = true;
  calls.length = 0;
  for (const f of [cloud.signIn, cloud.cancel, cloud.connectComputer, cloud.finish, cloud.notMe]) f.mockClear();
  window.location.hash = "#/onboarding";
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const settle = () => act(() => new Promise((r) => setTimeout(r, 0)));
const button = (name: string | RegExp) => [...host.querySelectorAll("button")].find((b) => (typeof name === "string" ? b.textContent === name : name.test(b.textContent)));
const click = (name: string | RegExp) => {
  const found = button(name);
  if (!found) throw new Error(`no ${String(name)} button`);
  act(() => found.click());
};
const screen = () => host.querySelector("[data-screen]")?.getAttribute("data-screen");

const unpaired: HubFrame = { t: "state", state: { phase: "unpaired" } };

/** Sign in, and the browser comes back with this answer. */
const arriveWith = async (arrival: { email: string; invitations: Array<{ name: string; invitedBy: string; role: string }>; canMake?: true }) => {
  click("Sign in");
  await act(async () => {
    cloud.arrive({ ok: true, arrival });
    await new Promise((r) => setTimeout(r, 0));
  });
};

it("back from the browser, nothing asks again who signed in: with no invitations, the teams connect at once", async () => {
  await mount(<OnboardingScreen />, unpaired);
  await arriveWith({ email: "sam@example.com", invitations: [] });
  await settle();
  expect(host.textContent).not.toContain("Signed in as");
  expect(cloud.finish).toHaveBeenCalledTimes(1);
  expect(cloud.finish).toHaveBeenCalledWith([]);
  expect(cloud.notMe).not.toHaveBeenCalled();
});

it("in no workspace and invited to none, back from the browser is straight to No workspace yet", async () => {
  await mount(<OnboardingScreen />, unpaired);
  await arriveWith({ email: "sam@example.com", invitations: [], canMake: true });
  expect(screen()).toBe("onboarding.no-team");
  expect(cloud.finish).not.toHaveBeenCalled();
});

it("asks about each invitation before anything connects: Join and Not now, then the teams connect with the ones joined", async () => {
  await mount(<OnboardingScreen />, unpaired);
  await arriveWith({
    email: "sam@example.com",
    invitations: [
      { name: "acme", invitedBy: "eve@other.example", role: "admin" },
      { name: "side", invitedBy: "kai@example.com", role: "member" },
    ],
  });
  expect(screen()).toBe("onboarding.invited");
  expect(host.querySelector("h1")?.textContent).toBe("eve@other.example invited you to acme");
  expect(host.textContent).toContain("You'd join as an admin. Join only if you know who sent it.");
  click("Not now");
  expect(host.querySelector("h1")?.textContent).toBe("kai@example.com invited you to side");
  expect(cloud.finish).not.toHaveBeenCalled();
  click("Join");
  await settle();
  expect(cloud.finish).toHaveBeenCalledTimes(1);
  expect(cloud.finish).toHaveBeenCalledWith([1]);
});
