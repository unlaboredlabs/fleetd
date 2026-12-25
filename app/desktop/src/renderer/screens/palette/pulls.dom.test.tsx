// @vitest-environment happy-dom
// ⌘K finds pull requests: the bot on screen's, read when the palette opens, and in every bot those its agents opened;
// a list that can't be read says so rather than that nothing matches.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AT, live, project, snapshot } from "../../src/data/fixtures.test-util";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { Palette } from "./Palette";
import { PaletteHost } from "./PaletteHost";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "linux", fixture: null }));

const PRS = {
  prs: [
    { repo: "acme/storefront", number: 41, title: "Charge a card once", state: "open", branch: "charge-once", updatedAt: AT },
    { repo: "acme/storefront", number: 38, title: "A calmer checkout page", state: "merged", updatedAt: AT },
  ],
  at: AT,
};
const AGENT = { taskId: "T5", laneId: "T5", role: "implementer", projectTitle: "Swim club", projectRef: { machineId: "devbox", projectId: "club" }, title: "Hall hire form", kind: "write", state: "done", pr: { repo: "acme/club", number: 7, state: "open", taskId: "T5" } };

let answer: (outcome: unknown) => void = () => undefined;
let asked: unknown[] = [];
let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
let host: HTMLDivElement;
let root: Root;
const hub: HubApi = {
  call: (tool, input) => {
    if (tool !== "pr_list") return Promise.resolve({ ok: true, output: {} } as never);
    asked.push(input);
    return new Promise((done) => (answer = done as never));
  },
  subscribe: (l) => ((send = l), () => undefined),
  resync: () => Promise.resolve(),
  focus: () => Promise.resolve(),
  chat: () => Promise.resolve(),
};

beforeEach(() => {
  asked = [];
  window.location.hash = "#/project/devbox/storefront";
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
});

const open = async (query: string) => {
  const layer = createDataLayer(hub);
  const show = (palette: boolean) =>
    act(async () => {
      root.render(
        <UiProvider>
          <DataProvider layer={layer}>
            <PaletteHost />
            {palette ? <Palette initialQuery={query} /> : null}
          </DataProvider>
        </UiProvider>,
      );
      await Promise.resolve();
    });
  await show(false);
  act(() => {
    send(live([]));
    send(snapshot(1));
    layer.store.setState({ agents: [AGENT] as never });
  });
  await show(true);
};
const settle = (outcome: unknown) => act(async () => (answer(outcome), await new Promise((done) => setTimeout(done, 0))));
const rows = () => [...document.querySelectorAll<HTMLElement>("[role=option]")];

it.each([
  ["charge a card", "Charge a card once", "#41 · Open"],
  ["#38", "A calmer checkout page", "#38 · Merged"],
  ["charge-once", "Charge a card once", "#41 · Open"],
])("finds the bot's pull request by %s", async (query, title, detail) => {
  await open(query);
  expect(asked).toEqual([{ projectRef: project }]);
  expect(document.body.textContent).toContain("Searching…");
  expect(document.body.textContent).not.toContain("Nothing matches.");
  await settle({ ok: true, output: PRS });
  expect([...document.querySelectorAll("[role=presentation]")].map((g) => g.textContent)).toContain("Pull requests");
  const row = rows().find((r) => r.textContent.includes(title));
  expect(row?.textContent).toContain(detail);
  act(() => row?.click());
  expect(window.location.hash).toMatch(/^#\/project\/devbox\/storefront\/prs\/acme\/storefront\/(41|38)$/u);
});

it("finds what another bot's agent opened", async () => {
  await open("hall hire");
  await settle({ ok: true, output: PRS });
  const row = rows().find((r) => r.textContent.includes("#7 · Open"));
  act(() => row?.click());
  expect(window.location.hash).toBe("#/project/devbox/club/prs/acme/club/7");
});

it.each([
  ["the list can't be read", { ok: false, error: { code: "INTERNAL", message: "down" } }],
  ["GitHub didn't answer for it", { ok: true, output: { ...PRS, prs: [], githubError: "rate limited" } }],
])("says so when %s, rather than that nothing matches", async (_, outcome) => {
  await open("zebra");
  await settle(outcome);
  expect(document.body.textContent).toContain("Couldn’t read all of this bot’s pull requests.");
  expect(document.body.textContent).not.toContain("Nothing matches.");
});

it("names the pages as they are called now", async () => {
  await open("");
  const hint = document.querySelector("input")?.placeholder;
  expect(hint).toContain("Factory");
  expect(hint).not.toContain("Status");
});
