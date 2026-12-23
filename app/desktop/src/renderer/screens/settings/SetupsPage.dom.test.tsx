// @vitest-environment happy-dom
// Settings › AI & models with the Recommended setup over its rows: the page waits for it rather than let it push them
// down, and when it comes later all the same, the rows stay under the pointer. Unread, it says so only where a setup
// could be on; a workspace that doesn't serve setups is never asked.
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AiSetup, AiSetupModel, AiSetupsGetOutput } from "../../../shared/contracts";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { domRoot, fakeHub, type Call } from "../dom.test-util";
import { AiPage } from "./Ai";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const OPUS: AiSetupModel = { company: "claude", model: "claude-opus-5-6", name: "Opus 5.6" };
const CLAUDE: AiSetup = { id: "claude", companies: ["claude"], lead: OPUS, agents: [OPUS], reviews: [OPUS], reviewed: "One", rules: ["Agents run on Opus 5.6."] };
/** How tall the section stands over the rows: as read, with its notice that something changed, and unread. */
const TALL = { read: 200, changed: 240, unread: 90 };

let view: AiSetupsGetOutput;
let connected: string[];
/** How long the setups take to come, and whether they come at all. */
let late: number;
let fails: boolean;

const dom = domRoot();
beforeEach(() => {
  vi.useFakeTimers();
  view = { canEdit: true, setups: [CLAUDE] };
  connected = ["claude"];
  late = 0;
  fails = false;
  // happy-dom lays nothing out: the rows stand under whatever the section takes.
  vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(() => {
    const section = document.querySelector<HTMLElement>("[data-part='ai.setup']");
    if (section === null) return 60;
    return 60 + (section.dataset["unread"] !== undefined ? TALL.unread : section.textContent.includes("no longer matches") ? TALL.changed : TALL.read);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const answer = async (tool: string) => {
  switch (tool) {
    case "ai_setups_get": {
      const [failed, out] = [fails, view];
      if (late > 0) await new Promise((r) => setTimeout(r, late));
      return failed ? { ok: false as const, error: { code: "internal", message: "database is locked" } } : { ok: true as const, output: out };
    }
    case "ai_models_get":
      return { ok: true as const, output: { canEdit: true, companies: ["claude", "openai", "google"].map((company) => ({ company, connected: connected.includes(company), models: [] })) } };
    case "claude_accounts_get":
      return { ok: true as const, output: { leadsRunOn: { kind: "machine_login" }, settings: { membersUseHubApi: true }, people: [], ...(connected.includes("claude") ? { hubApi: { sealedOn: [], updatedAt: "2026-12-09T10:00:00.000Z" } } : {}) } };
    default:
      return { ok: false as const, error: { code: "not_found", message: `${tool} isn't faked` } };
  }
};

const pass = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

const open = async (features: string[] = ["ai_setups"]) => {
  const calls: Call[] = [];
  const fake = fakeHub(answer, calls);
  const layer = createDataLayer(fake.hub);
  await act(async () => {
    dom.root.render(
      <UiProvider>
        <DataProvider layer={layer}>
          <AiPage />
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    fake.push({ t: "state", state: { phase: "live", hub: "devbox:4710", protocol: 1, features } });
    fake.push({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects: [] } } as never);
    await Promise.resolve();
  });
  await pass(20);
  return { calls, again: async () => {
    act(() => void layer.queryClient.invalidateQueries());
    await pass(20);
  } };
};
const rows = () => dom.host.querySelector("[data-part='ai']");
const section = () => dom.host.querySelector<HTMLElement>("[data-part='ai.setup']");
const scrolled = () => dom.host.querySelector<HTMLElement>("[data-screen='settings.ai']")?.scrollTop;

it("shows its rows and the setup over them together, once the setup is read", async () => {
  late = 2000;
  await open();
  expect(rows()).toBeNull();
  expect(dom.host.textContent).toBe("AI & modelsLoading…");
  await pass(2000);
  expect(section()?.textContent).toContain("Opus 5.6");
  expect(rows()).not.toBeNull();
  expect(scrolled()).toBe(0);
});

it("waits three seconds at most, and a setup that comes after that leaves the rows where they are", async () => {
  late = 5000;
  await open();
  await pass(3000);
  expect(rows()).not.toBeNull();
  expect(section()).toBeNull();
  await pass(2000);
  expect(section()).not.toBeNull();
  expect(scrolled()).toBe(TALL.read);
});

it("leaves the rows where they are when a provider is connected while the page is open", async () => {
  view = { canEdit: true, setups: [] };
  connected = [];
  const page = await open();
  expect(rows()).not.toBeNull();
  expect(section()).toBeNull();
  view = { canEdit: true, setups: [CLAUDE] };
  connected = ["claude"];
  await page.again();
  expect(section()).not.toBeNull();
  expect(scrolled()).toBe(TALL.read);
});

it("lets a setup that is on grow in place, for its notice to be seen", async () => {
  view = { canEdit: true, setups: [CLAUDE], on: { setup: CLAUDE, drift: [] } };
  const page = await open();
  view = { canEdit: true, setups: [CLAUDE], on: { setup: CLAUDE, drift: ["Leads now run on Opus 5.5, high"] } };
  await page.again();
  expect(section()?.textContent).toContain("no longer matches");
  expect(scrolled()).toBe(0);
});

it("says calmly that a setup couldn't be read, and Try again brings it in place", async () => {
  fails = true;
  await open();
  await pass(1000);
  expect(section()?.textContent).toBe("Recommended setupCouldn’t load this just now. A setup that is on stays on.Try again");
  expect(dom.host.textContent).not.toContain("database");
  fails = false;
  await act(async () => {
    section()?.querySelector("button")?.click();
    await Promise.resolve();
  });
  await pass(20);
  expect(section()?.textContent).toContain("Opus 5.6");
  expect(scrolled()).toBe(0);
});

it.each([["nothing", []], ["only Google", ["google"]]])("with %s connected, a failed read shows nothing at all", async (_name, companies) => {
  connected = companies;
  fails = true;
  await open();
  await pass(1000);
  expect(rows()).not.toBeNull();
  expect(section()).toBeNull();
  expect(dom.host.textContent).not.toContain("Couldn’t load this just now. A setup");
});

it("on a workspace that doesn't serve setups, shows its rows at once and never asks", async () => {
  const { calls } = await open([]);
  expect(rows()).not.toBeNull();
  expect(section()).toBeNull();
  expect(calls.filter((c) => c.tool.startsWith("ai_setup"))).toEqual([]);
});
