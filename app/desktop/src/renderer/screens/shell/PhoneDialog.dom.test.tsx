// @vitest-environment happy-dom
// Open on your phone's dialog: on a cloud workspace a QR code of the cloud's one-time link, a fresh one as each runs
// out a few times and then New code; the cloud's refusal as written with Try again; the phone's name once it is in.
// On a self-hosted hub the hub's pairing code, with how long it lasts. The link is never in the page's attributes.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentKeyInfo, PairCodeCreateOutput, PeopleListOutput } from "../../../shared/contracts";
import type { PhoneLinkOutcome } from "../../../shared/cloud";
import { UiProvider } from "../../ui";
import { lifeLeft, PhoneDialog, RENEWALS } from "./PhoneDialog";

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

it("shows the cloud's link as a QR code, never in an attribute, and Get the phone app opens the app's page", async () => {
  render();
  expect(text()).toContain("Making a code…");
  await settle();
  expect(minted).toEqual(["acme"]);
  expect(document.querySelector('svg[role="img"]')).not.toBeNull();
  expect(text()).toContain("Scan with your phone's camera.");
  expect(document.body.innerHTML).not.toContain("fp_");
  act(() => button("Get the phone app")?.click());
  expect(opened).toEqual(["https://fleetd.sh/docs/mobile"]);
});

it("fetches a fresh code just before each runs out, a few times, then asks for New code", async () => {
  render();
  await settle();
  for (let i = 1; i <= RENEWALS; i++) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2 * 60_000 - 5_000);
    });
    expect(minted).toHaveLength(i + 1);
  }
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2 * 60_000);
  });
  expect(minted).toHaveLength(RENEWALS + 1);
  expect(text()).toContain("This code ran out.");
  expect(document.querySelector('svg[role="img"]')).toBeNull();
  act(() => button("New code")?.click());
  await settle();
  expect(minted).toHaveLength(RENEWALS + 2);
  expect(document.querySelector('svg[role="img"]')).not.toBeNull();
});

it("shows the cloud's refusal as written, and Try again makes another", async () => {
  answer = () => ({ ok: false, failure: { code: "not_found", message: "fleetd cloud can't do this yet.", fix: "Sign in on the phone instead." } });
  render();
  await settle();
  expect(document.querySelector('[role="alert"]')?.textContent).toBe("fleetd cloud can't do this yet.Sign in on the phone instead.");
  answer = () => ({ ok: true, link: `https://fleetd.sh/phone#${grant(9)}`, expiresAt: new Date(Date.now() + 2 * 60_000).toISOString() });
  act(() => button("Try again")?.click());
  await settle();
  expect(document.querySelector('svg[role="img"]')).not.toBeNull();
});

it("names the phone once it is signed in, and stops making codes", async () => {
  render();
  await settle();
  world.people = people([device("k_laptop", "Laptop"), device("k_phone", "Ada's iPhone")]);
  render();
  expect(document.querySelector('[role="status"]')?.textContent).toBe("Ada's iPhone is signed in.");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10 * 60_000);
  });
  expect(minted).toHaveLength(1);
  act(() => button("Done")?.click());
  expect(closed).toBe(1);
});

it("on a self-hosted hub, shows its pairing code with how long it lasts, and asks the cloud nothing", async () => {
  world.hub = { id: "home", label: "devbox" };
  render();
  await settle();
  expect(world.paired).toEqual([["pair_code_create", { hubUrl: "http://devbox:4790" }]]);
  expect(minted).toEqual([]);
  expect(text()).toContain("Scan with the fleetd app on your phone, or its camera.");
  expect(text()).toContain("Works once, for 15 more minutes");
});

it("reads a code's end by this computer's clock, and a clock that's off as a fresh two minutes", () => {
  expect(lifeLeft("2026-12-11T10:31:30.000Z", NOW)).toBe(90_000);
  expect(lifeLeft("2026-12-11T10:45:00.000Z", NOW)).toBe(15 * 60_000);
  // Ahead of the cloud's clock: the code would read as run out on arrival.
  expect(lifeLeft("2026-12-11T10:20:00.000Z", NOW)).toBe(2 * 60_000);
  // Behind it by an hour: not good for an hour.
  expect(lifeLeft("2026-12-11T11:32:00.000Z", NOW)).toBe(2 * 60_000);
  expect(lifeLeft("not a time", NOW)).toBe(2 * 60_000);
});
