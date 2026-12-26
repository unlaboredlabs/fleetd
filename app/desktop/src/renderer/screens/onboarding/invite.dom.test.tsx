// @vitest-environment happy-dom
// An opened invite link: who sent it, to which workspace and as what, with Join alone, its address and code out of
// sight. Joined, the screen goes, even where the first workspace's address is the one already open. A used one says so.
import { act } from "react";
import { expect, it, vi } from "vitest";
import type { HubFrame } from "../../../shared/hub";
import type { InviteLook, PairLook, PairOutcome } from "../../../shared/pairing";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { domRoot, settle } from "../dom.test-util";
import { OnboardingScreen } from "./OnboardingScreen";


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

const dom = domRoot({
  before: () => {
    pair.look.mockClear();
    pair.redeem.mockClear();
  },
});
const button = (name: string) => [...dom.host.querySelectorAll("button")].find((b) => b.textContent === name);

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
    dom.root.render(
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

it("reads who invited them, to what and as what, with one button to join and no address or code in sight", async () => {
  await open({ kind: "invite", invite });
  expect(dom.host.querySelector("h1")?.textContent).toBe("Ada invited you to Lantern Workshop as a member");
  expect(dom.host.querySelectorAll("input")).toHaveLength(0);
  expect(dom.host.textContent).not.toMatch(/100\.64|ABCD/u);
  expect(pair.redeem).not.toHaveBeenCalled();
  act(() => button("Join")?.click());
  await settle();
  expect(pair.redeem).toHaveBeenCalledExactlyOnceWith({ hub: "http://100.64.0.1:4790", code: "ABCD-2345", target: { label: "Lantern Workshop" } });
  expect(window.location.hash).not.toContain("onboarding");
});

it("says a used invite is used, and whom to ask, with no way to join", async () => {
  await open({ kind: "invite", invite: { ...invite, state: "used" } });
  expect(dom.host.querySelector("h1")?.textContent).toBe("This invite was already used");
  expect(dom.host.textContent).toContain("Ask Ada for a new one.");
  expect(button("Join")).toBeUndefined();
});

it("used by the time they press Join, it says so then", async () => {
  await open({ kind: "invite", invite });
  pair.redeem.mockResolvedValueOnce({ ok: false, failure: { code: "pair_code_used", message: "This code was used." } });
  says.look = { kind: "invite", invite: { ...invite, state: "used" } };
  act(() => button("Join")?.click());
  await settle();
  await settle();
  expect(dom.host.querySelector("h1")?.textContent).toBe("This invite was already used");
});

it("opens the workspace this app is already in", async () => {
  await open({ kind: "invite", invite, here: { id: "hub", label: "Lantern Workshop" } });
  expect(dom.host.querySelector("h1")?.textContent).toBe("You're already in Lantern Workshop");
  expect(button("Join")).toBeUndefined();
  act(() => button("Open Lantern Workshop")?.click());
  expect(window.location.hash).not.toContain("onboarding");
});

it("goes on to the connect form for a code that is no invite", async () => {
  await open({ kind: "code" });
  expect(dom.host.querySelectorAll("input").length).toBeGreaterThan(0);
});
