// @vitest-environment happy-dom
// An opened invite link: who sent it, to which workspace and as what, with Join alone, its address and code out of
// sight. Joined, the screen goes, even where the first workspace's address is the one already open. A used one says so.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HubFrame } from "../../../shared/hub";
import type { InviteLook, PairLook, PairOutcome } from "../../../shared/pairing";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { OnboardingScreen } from "./OnboardingScreen";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { pair, says } = vi.hoisted(() => {
  const says: { look: unknown } = { look: null };
  const pair = {
    look: vi.fn(() => Promise.resolve(says.look as PairLook)),
    redeem: vi.fn((): Promise<PairOutcome> => Promise.resolve({ ok: true, hubName: "your console", hub: "hub" })),
    start: () => Promise.resolve({ appPair: null, problem: null, probe: { answers: false, hub: "http://127.0.0.1:4790" } }),
    store: () => Promise.resolve(null),
    probe: (hub: string) => Promise.resolve({ answers: false, hub }),
    setup: () => Promise.resolve({ ok: true, terminal: "a terminal" }),
  };
  vi.stubGlobal("fleetd", {
    platform: "linux",
    fixture: null,
    app: { presence: () => Promise.resolve(true), linkHandler: () => Promise.resolve({ packaged: false }) },
    pair,
    cloud: { state: () => Promise.resolve({ available: false, email: null, domain: "fleetd.dev" }) },
  });
  return { pair, says };
});

const LINK = "#/onboarding?hub=http%3A%2F%2F100.64.0.1%3A4790&code=ABCD-2345";
const invite: InviteLook = { state: "open", person: "Max", role: "member", own: false, invitedBy: "Ada", workspace: "Lantern Workshop" };

let host: HTMLDivElement;
let root: Root;
const settle = () => act(() => new Promise((r) => setTimeout(r, 0)));
const button = (name: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === name);

const open = async (look: PairLook) => {
  says.look = look;
  window.location.hash = LINK;
  let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const hub: HubApi = {
    call: () => Promise.resolve({ ok: true, output: {} }),
    subscribe: (l) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  act(() =>
    root.render(
      <DataProvider layer={createDataLayer(hub)}>
        <UiProvider>
          <OnboardingScreen hub="http://100.64.0.1:4790" code="ABCD-2345" />
        </UiProvider>
      </DataProvider>,
    ),
  );
  act(() => send({ t: "state", state: { phase: "unpaired" } } satisfies HubFrame));
  await settle();
  await settle();
};

beforeEach(() => {
  pair.look.mockClear();
  pair.redeem.mockClear();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

it("reads who invited them, to what and as what, with one button to join and no address or code in sight", async () => {
  await open({ kind: "invite", invite });
  expect(host.querySelector("h1")?.textContent).toBe("Ada invited you to Lantern Workshop as a member");
  expect(host.querySelectorAll("input")).toHaveLength(0);
  expect(host.textContent).not.toMatch(/100\.64|ABCD/u);
  expect(pair.redeem).not.toHaveBeenCalled();
  act(() => button("Join")?.click());
  await settle();
  expect(pair.redeem).toHaveBeenCalledExactlyOnceWith({ hub: "http://100.64.0.1:4790", code: "ABCD-2345", target: { label: "Lantern Workshop" } });
  expect(window.location.hash).not.toContain("onboarding");
});

it("says a used invite is used, and whom to ask, with no way to join", async () => {
  await open({ kind: "invite", invite: { ...invite, state: "used" } });
  expect(host.querySelector("h1")?.textContent).toBe("This invite was already used");
  expect(host.textContent).toContain("Ask Ada for a new one.");
  expect(button("Join")).toBeUndefined();
});

it("used by the time they press Join, it says so then", async () => {
  await open({ kind: "invite", invite });
  pair.redeem.mockResolvedValueOnce({ ok: false, failure: { code: "pair_code_used", message: "This code was used." } });
  says.look = { kind: "invite", invite: { ...invite, state: "used" } };
  act(() => button("Join")?.click());
  await settle();
  await settle();
  expect(host.querySelector("h1")?.textContent).toBe("This invite was already used");
});

it("opens the workspace this app is already in", async () => {
  await open({ kind: "invite", invite, here: { id: "hub", label: "Lantern Workshop" } });
  expect(host.querySelector("h1")?.textContent).toBe("You're already in Lantern Workshop");
  expect(button("Join")).toBeUndefined();
  act(() => button("Open Lantern Workshop")?.click());
  expect(window.location.hash).not.toContain("onboarding");
});

it("goes on to the connect form for a code that is no invite", async () => {
  await open({ kind: "code" });
  expect(host.querySelectorAll("input").length).toBeGreaterThan(0);
});
