// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi } from "vitest";
import type { CloudState, FinishOutcome, SignInOutcome } from "../../../shared/cloud";
import type { HubFrame, HubState } from "../../../shared/hub";
import { emptyChat } from "../../src/data/chat";
import { snapshot } from "../../src/data/fixtures.test-util";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider, HubScope, useDataLayer } from "../../src/data/react";
import { selectChat } from "../../src/data/selectors";
import { UiProvider } from "../../ui";
import { domRoot, settle } from "../dom.test-util";
import { resetCloud } from "./cloud";
import { OnboardingScreen } from "./OnboardingScreen";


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

let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
let layer: ReturnType<typeof createDataLayer>;
const calls: Array<{ tool: string; input: unknown }> = [];

const dom = domRoot({
  before: () => {
    resetCloud();
    cloud.available = true;
    calls.length = 0;
    for (const f of [cloud.signIn, cloud.cancel, cloud.connectComputer, cloud.finish, cloud.notMe]) f.mockClear();
    window.location.hash = "#/onboarding";
  },
});

const mount = async (screen: React.ReactNode, first: HubFrame) => {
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
  layer = createDataLayer(hub);
  act(() => {
    dom.root.render(
      <DataProvider layer={layer}>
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

const button = (name: string | RegExp) => [...dom.host.querySelectorAll("button")].find((b) => (typeof name === "string" ? b.textContent === name : name.test(b.textContent)));
const click = (name: string | RegExp) => {
  const found = button(name);
  if (!found) throw new Error(`no ${String(name)} button`);
  act(() => found.click());
};
const screen = () => dom.host.querySelector("[data-screen]")?.getAttribute("data-screen");

const unpaired: HubFrame = { t: "state", state: { phase: "unpaired" } };

/** Sign in, and the browser comes back with this answer. */
const arriveWith = async (arrival: { email: string; invitations: Array<{ name: string; invitedBy: string; role: string }>; canMake?: true }) => {
  click("Sign in");
  await act(async () => {
    cloud.arrive({ ok: true, arrival });
    await new Promise((r) => setTimeout(r, 0));
  });
};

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
  expect(dom.host.querySelector("h1")?.textContent).toBe("eve@other.example invited you to acme");
  expect(dom.host.textContent).toContain("You'd join as an admin. Join only if you know who sent it.");
  click("Not now");
  expect(dom.host.querySelector("h1")?.textContent).toBe("kai@example.com invited you to side");
  expect(cloud.finish).not.toHaveBeenCalled();
  click("Join");
  await settle();
  expect(cloud.finish).toHaveBeenCalledTimes(1);
  expect(cloud.finish).toHaveBeenCalledWith([1]);
});

/** `#/onboarding?add`, opened from the chat, with only a workspace of the person's own paired. */
const adding = async () => {
  window.location.hash = "#/";
  window.location.hash = "#/onboarding?add";
  await mount(<OnboardingScreen />, { t: "state", state: { phase: "live", hub: "http://127.0.0.1:4790", since: "2026-12-24T10:00:00.000Z", protocol: 1 } as never });
};
const escape = () => act(() => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));

it("adds a workspace from the first screen's two ways in, Sign in among them", async () => {
  await adding();
  expect(screen()).toBe("onboarding.ways");
  expect(dom.host.querySelector("h1")?.textContent).toBe("Add a workspace");
  click("Sign in");
  expect(cloud.signIn).toHaveBeenCalledTimes(1);
  escape();
  expect(cloud.cancel).toHaveBeenCalledTimes(1);
});

it("goes back from adding a workspace by Escape, from the form to the two ways, then to the page before", async () => {
  const back = vi.spyOn(window.history, "back").mockImplementation(() => undefined);
  await adding();
  click(/^Use your own workspace/);
  expect(screen()).toBe("onboarding");
  escape();
  expect(screen()).toBe("onboarding.ways");
  expect(back).not.toHaveBeenCalled();
  escape();
  // happy-dom keeps no history: the app then goes home rather than back.
  expect(back.mock.calls.length === 1 || window.location.hash === "#/").toBe(true);
  back.mockRestore();
});

it("offers two ways in on a Mac too, none of them for its agents", async () => {
  (window.fleetd as { platform: string }).platform = "darwin";
  await mount(<OnboardingScreen />, unpaired);
  expect(screen()).toBe("onboarding.ways");
  expect(dom.host.textContent).not.toContain("for agents");
  (window.fleetd as { platform: string }).platform = "linux";
});

const refused = (message = "The workspace refused the key (unauthorized)."): HubFrame => ({ t: "state", state: { phase: "refused", hub: "https://acme.fleetd.dev", message } });
function Theirs({ codePaired }: { codePaired?: true }) {
  const layer = useDataLayer();
  return (
    <HubScope hub={{ id: layer.hub, label: "Lantern Workshop", layer, cloud: true, ...(codePaired === undefined ? {} : { codePaired }) }}>
      <OnboardingScreen />
    </HubScope>
  );
}

it("a fleetd cloud workspace that ended this app's sign-in asks to sign in again, not for a pairing code", async () => {
  await mount(<Theirs />, refused());
  expect(screen()).toBe("onboarding.again");
  expect(dom.host.querySelector("h1")?.textContent).toBe("Sign in to Lantern Workshop again");
  expect(dom.host.textContent).not.toContain("fleetd pair");
  click("Sign in again");
  expect(screen()).toBe("onboarding.signin");
  await act(async () => {
    cloud.arrive({ ok: false, failure: { code: "refused", message: "The browser came back without signing you in.", fix: "Nothing was changed. Sign in again." } });
    await new Promise((r) => setTimeout(r, 0));
  });
  expect(screen()).toBe("onboarding.again");
  expect(dom.host.textContent).toContain("The browser came back without signing you in.");
  click("Sign in again");
  await act(async () => {
    cloud.arrive({ ok: true, arrival: { email: "sam@example.com", invitations: [] } });
    await new Promise((r) => setTimeout(r, 0));
  });
  expect(cloud.finish).toHaveBeenCalledWith([]);
});

it("a message still waiting when the sign-in ended is neither shown nor sent as whoever signs in again, and goes once its writer is back", async () => {
  const chat = "devbox/storefront";
  const hub = "https://acme.fleetd.dev";
  const frames = (...f: HubFrame[]) =>
    act(async () => {
      f.forEach((frame) => send(frame));
      await new Promise((r) => setTimeout(r, 0));
    });
  const state = (s: HubState): HubFrame => ({ t: "state", state: s });
  const shown = () => (selectChat(chat)({ ...layer.store.getState(), chats: { [chat]: { ...emptyChat, cached: true } } })?.items ?? []).map((i) => i.text).filter((text) => text === "only from Sam");
  const sent = () => calls.filter((c) => c.tool === "chat_send").map((c) => c.input);
  /** The key ends, and this member presses Sign in again and comes back from the browser. */
  const signInAgain = async (was: { key: string; me: string }, now: { key: string; me: string }) => {
    await frames(state({ phase: "refused", hub, message: "The workspace refused the key (unauthorized).", ...was }));
    expect(screen()).toBe("onboarding.again");
    click("Sign in again");
    await act(async () => {
      cloud.arrive({ ok: true, arrival: { email: `${now.me}@example.com`, invitations: [] } });
      await new Promise((r) => setTimeout(r, 0));
    });
    await frames(state({ phase: "connecting", hub, attempt: 0, key: now.key }));
    expect(shown()).toEqual([]);
    await frames(state({ phase: "live", hub, protocol: 1, ...now }), snapshot(1));
  };
  await mount(<Theirs />, state({ phase: "live", hub, protocol: 1, key: "k1", me: "sam" }));
  await frames(snapshot(1), state({ phase: "retrying", hub, reason: "closed", retryAt: 1, key: "k1", me: "sam" }));
  void layer.chat.send(chat, { text: "only from Sam" }, "c1");
  expect(shown()).toEqual(["only from Sam"]);

  await signInAgain({ key: "k1", me: "sam" }, { key: "k2", me: "lee" });
  expect(shown()).toEqual([]);
  expect(sent()).toEqual([]);

  await signInAgain({ key: "k2", me: "lee" }, { key: "k3", me: "sam" });
  expect(sent()).toEqual([expect.objectContaining({ clientRequestId: "c1", text: "only from Sam", by: "sam" })]);
});

it("a refused key still asks for a pairing code where one made it", async () => {
  await mount(<Theirs codePaired />, refused());
  expect(screen()).toBe("onboarding");
  expect(dom.host.textContent).toContain("fleetd pair");
});

it("a refused key still asks for a pairing code where this build has no fleetd cloud", async () => {
  cloud.available = false;
  await mount(<Theirs />, refused());
  expect(screen()).toBe("onboarding");
});
