// @vitest-environment happy-dom
// Open on your phone's dialog: on a cloud workspace a QR code of the cloud's one-time link, a fresh one as each runs
// out, a minute early, for ten minutes, and then New code; the cloud's refusal as written with Try again; the phone's name once it is in.
// On a self-hosted hub the hub's pairing code, with how long it lasts. The link is never in the page's attributes.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentKeyInfo, PairCodeCreateOutput, PeopleListOutput } from "../../../shared/contracts";
import type { PhoneLinkOutcome } from "../../../shared/cloud";
import { UiProvider } from "../../ui";
import { PhoneDialog } from "./PhoneDialog";

type Hub = { id: string; label: string; cloud?: true; codePaired?: true };
const world: { hub: Hub; people: PeopleListOutput | undefined; paired: unknown[] } = vi.hoisted(() => ({ hub: { id: "acme", label: "acme" }, people: undefined, paired: [] }));
vi.mock("../../src/data/react", () => ({
  useHub: () => world.hub,
  useData: (pick: (s: { hub: { phase: string; hub: string } }) => unknown) => pick({ hub: { phase: "live", hub: "http://devbox:4790" } }),
}));
vi.mock("../admin/usePeople", () => ({ usePeople: () => ({ data: world.people }) }));
vi.mock("../settings/hub", () => ({
  errorText: (e: unknown) => String(e),
  useHubCall: () => (tool: string, input: unknown) => {
    world.paired.push([tool, input]);
    const out: PairCodeCreateOutput = { code: "ABCD-EFGH", hubUrl: "http://devbox:4790", link: "fleetd://pair?hub=http%3A%2F%2Fdevbox%3A4790&code=ABCD-EFGH", expiresAt: new Date(Date.now() + 15 * 60_000).toISOString() };
    return Promise.resolve(out);
  },
}));

const NOW = Date.parse("2026-12-11T10:30:00.000Z");
const minted: string[] = [];
const opened: string[] = [];
let answer: () => PhoneLinkOutcome;
const grant = (n: number) => `fp_${String(n).padStart(43, "A")}`;
vi.stubGlobal("fleetd", {
  platform: "linux",
  openExternal: (url: string) => (opened.push(url), Promise.resolve({ ok: true })),
  cloud: {
    phoneLink: (hub: string) => {
      minted.push(hub);
      return Promise.resolve(answer());
    },
  },
});

const device = (keyId: string, name: string): AgentKeyInfo => ({ keyId, name, kind: "human", createdAt: "2026-12-01T10:00:00.000Z", person: { personId: "p_me" } }) as unknown as AgentKeyInfo;
const people = (devices: AgentKeyInfo[]): PeopleListOutput => ({ people: [], devices, invites: [], me: "p_me" });

let host: HTMLDivElement;
let root: Root;
let closed = 0;
const render = () =>
  act(() =>
    root.render(
      <UiProvider>
        <PhoneDialog open onClose={() => closed++} />
      </UiProvider>,
    ),
  );
const settle = async () => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
};
const text = () => document.body.textContent;
const button = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === name);

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  minted.length = 0;
  opened.length = 0;
  world.paired.length = 0;
  closed = 0;
  world.hub = { id: "acme", label: "acme", cloud: true };
  world.people = people([device("k_laptop", "Laptop")]);
  let n = 0;
  answer = () => ({ ok: true, link: `https://fleetd.sh/phone#${grant(++n)}`, expiresAt: new Date(Date.now() + 2 * 60_000).toISOString() });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

it("shows the cloud's link as a QR code, never in an attribute, and the iPhone app's button goes to the App Store", async () => {
  render();
  expect(text()).toContain("Making a code…");
  await settle();
  expect(minted).toEqual(["acme"]);
  expect(document.querySelector('svg[role="img"]')).not.toBeNull();
  expect(text()).toContain("Scan with your phone's camera.");
  expect(document.body.innerHTML).not.toContain("fp_");
  act(() => button("Get the iPhone app")?.click());
  expect(opened).toEqual(["https://apps.apple.com/us/app/fleetd/id6828359033"]);
  expect(text()).toContain("Android: not yet.");
  expect(text()).not.toContain("Workspace");
});

it("shows each code for a minute of its two, so one scanned as it changes still has time, for ten minutes in all", async () => {
  render();
  await settle();
  const pass = async (ms: number) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  };
  for (let shown = 1; shown <= 8; shown++) {
    expect(minted).toHaveLength(shown);
    await pass(59_000);
    expect(minted).toHaveLength(shown);
    await pass(1_000);
  }
  // The ninth is the last, shown its whole life.
  expect(minted).toHaveLength(9);
  await pass(119_000);
  expect(document.querySelector('svg[role="img"]')).not.toBeNull();
  await pass(1_000);
  expect(minted).toHaveLength(9);
  expect(text()).toContain("This code ran out.");
  act(() => button("New code")?.click());
  await settle();
  expect(minted).toHaveLength(10);
});

it("on a self-hosted hub, shows its pairing code with how long it lasts, and asks the cloud nothing", async () => {
  world.hub = { id: "home", label: "devbox" };
  render();
  await settle();
  expect(world.paired).toEqual([["pair_code_create", { hubUrl: "http://devbox:4790" }]]);
  expect(minted).toEqual([]);
  expect(text()).toContain("Scan with the fleetd app on your phone, or its camera.");
  expect(text()).toContain("Works once, for 15 more minutes");
  // For a phone whose camera can't scan it.
  expect(text()).toContain("http://devbox:4790");
  expect(text()).toContain("ABCD-EFGH");
});
