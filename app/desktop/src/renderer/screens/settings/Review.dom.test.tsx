// @vitest-environment happy-dom
// Settings › Bot › Review over a fake hub: an older hub's silence reads Standard, with no Second opinion; a pick saves
// review with project_settings_set and shows at once, its line with its rough cost; Second opinion shows the hub's own
// line and pick; with no profile on another provider, an admin gets Connect Google and a member only the line; a
// refusal says why.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProjectSettings as Settings, ReviewLevel } from "../../../shared/contracts";
import type { HubFrame } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { sectionRead } from "./projectReads.test-util";
import { ProjectSettings } from "./Projects";
import { secondOpinionInput, secondOpinionOf, SECOND_AUTO } from "./reviewModel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const AT = "2026-11-09T10:00:00.000Z";
const base: Settings = {
  machineId: "devbox",
  projectId: "p1",
  title: "storefront",
  workspaceRoot: "/home/w/src/storefront",
  setup: { commands: [], inputs: [] },
  env: [],
};
const USABLE: Pick<Settings, "secondOpinion" | "secondOpinionChoices"> = {
  secondOpinion: { profile: "gemini", picked: false, line: "Picked automatically: the strongest coding profile on another provider." },
  secondOpinionChoices: ["gemini", "gemini-fast"],
};
const NONE: Pick<Settings, "secondOpinion" | "secondOpinionChoices"> = {
  secondOpinion: { picked: false, line: "No profile on another provider, so risky PRs get no second opinion." },
  secondOpinionChoices: [],
};

const snapshot = (review: ReviewLevel | undefined, cursor = 1): HubFrame => ({
  t: "snapshot",
  snapshot: {
    cursor,
    attention: [],
    machines: [{ machineId: "devbox", name: "devbox", nodeVersion: "1", status: "online", lastSeenAt: AT, tags: [] }],
    projects: [
      {
        machineId: "devbox",
        projectId: "p1",
        title: "storefront",
        workspaceRoot: "/home/w/src/storefront",
        threads: { running: 0, waiting: 0, idle: 0, failed: 0 },
        lastActivityAt: AT,
        ...(review === undefined ? {} : { review }),
      },
    ],
  },
});

let host: HTMLDivElement;
let root: Root;
let calls: Array<{ tool: string; input: unknown }>;
let refuse: boolean;
let admin: boolean;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  calls = [];
  refuse = false;
  admin = true;
  window.location.hash = "#/settings/projects?for=devbox/p1";
  vi.stubGlobal("fleetd", { platform: "linux" });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const settle = () => act(async () => new Promise((r) => setTimeout(r, 0)));

const render = async (review: ReviewLevel | undefined, second: Pick<Settings, "secondOpinion" | "secondOpinionChoices"> = {}) => {
  let listener: (frame: HubFrame) => void = () => undefined;
  const hub: HubApi = {
    call: (tool, input) => {
      calls.push({ tool, input });
      if (tool === "project_settings_set" && refuse) {
        return Promise.resolve({ ok: false, error: { code: "forbidden", message: "Only a person picks how deeply a bot's PRs are reviewed." } });
      }
      if (tool === "hub_info" && !admin) return Promise.resolve({ ok: true, output: { admin: false, me: { personId: "p-bea", name: "Bea", role: "member", createdAt: AT } } });
      if (tool === "antigravity_status") return Promise.resolve({ ok: true, output: { machines: [], keyIn: [] } });
      if (tool === "mcp_servers_get") return Promise.resolve({ ok: true, output: { global: [], project: [], userServers: true } });
      const section = sectionRead(tool);
      if (section !== undefined) return Promise.resolve(section);
      return Promise.resolve({ ok: true, output: { settings: { ...base, ...second } } });
    },
    subscribe: (l) => ((listener = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  await act(async () => {
    root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(hub)}>
          <ProjectSettings route={{ tab: "projects", prompt: null, for: "devbox/p1" }} />
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    listener({ t: "state", state: { phase: "live", hub: "devbox:4710", protocol: 1 } });
    listener(snapshot(review));
    await new Promise((r) => setTimeout(r, 0));
  });
  await settle();
  await settle();
  return async (frame: HubFrame) => {
    await act(async () => {
      listener(frame);
      await new Promise((r) => setTimeout(r, 0));
    });
    await settle();
  };
};

const group = () => document.querySelector('[role="group"][aria-label="Review"]');
const pressed = () => [...(group()?.querySelectorAll("button") ?? [])].find((b) => b.getAttribute("aria-pressed") === "true")?.textContent;
const button = (name: string) => [...document.querySelectorAll("button")].find((x) => x.textContent === name);
const second = () => document.querySelector('section[aria-label="Second opinion"]');
const sets = () => calls.filter((c) => c.tool === "project_settings_set").map((c) => c.input);
const click = async (b: HTMLElement) => {
  await act(async () => {
    b.click();
    await Promise.resolve();
  });
  await settle();
};

it("reads Standard while the hub says nothing, saves a pick at once, and follows the hub", async () => {
  const next = await render(undefined, USABLE);
  expect(pressed()).toBe("Standard");
  expect(document.body.textContent).toContain("Standard: one reviewer reads each PR.");
  // One reviewer has no second opinion to pick.
  expect(second()).toBeNull();
  await click(button("Auto") as HTMLElement);
  expect(pressed()).toBe("Auto");
  expect(document.body.textContent).toContain("Auto: risky PRs also get a breaker and a second opinion. About 8–14% more tokens per merged PR.");
  expect(sets()).toEqual([{ machineId: "devbox", projectId: "p1", review: "auto" }]);
  await next(snapshot("auto", 2));
  expect(pressed()).toBe("Auto");
  // The hub's own line, and its automatic pick named in the picker.
  expect(second()?.textContent).toContain("Picked automatically: the strongest coding profile on another provider.");
  expect(second()?.querySelector('[aria-label="Second opinion"]')?.textContent).toBe("Automatic (gemini)");
  await click(button("Thorough") as HTMLElement);
  expect(document.body.textContent).toContain("Thorough: every PR gets the breaker and a second opinion. About 27–35% more tokens per merged PR.");
});

it("says plainly when no other provider has a profile, with Connect Google for an admin", async () => {
  await render("auto", NONE);
  expect(second()?.textContent).toContain("No profile on another provider, so risky PRs get no second opinion.");
  expect(second()?.querySelector('[aria-label="Second opinion"]')).toBeNull();
  expect(button("Connect Google")).toBeDefined();
});

it("shows a member the line alone, its picks off", async () => {
  admin = false;
  await render("auto", NONE);
  expect(second()?.textContent).toContain("No profile on another provider");
  expect(button("Connect Google")).toBeUndefined();
  expect([...(group()?.querySelectorAll("button") ?? [])].every((b) => b.disabled)).toBe(true);
});

it("has no Second opinion row on a hub that doesn't say", async () => {
  await render("thorough");
  expect(pressed()).toBe("Thorough");
  expect(second()).toBeNull();
});

it("says why when the hub refuses, and shows the saved pick again", async () => {
  refuse = true;
  await render("auto", USABLE);
  await click(button("Standard") as HTMLElement);
  expect(pressed()).toBe("Auto");
  expect(document.body.textContent).toContain("Only a person picks how deeply a bot's PRs are reviewed.");
});

it("saves a profile pick, and Automatic drops it", () => {
  expect(secondOpinionInput("gemini")).toEqual({ reviewSecondOpinion: "gemini" });
  expect(secondOpinionInput(SECOND_AUTO)).toEqual({ reviewSecondOpinionAuto: true });
  expect(secondOpinionOf({ secondOpinion: { profile: "gemini-fast", picked: true, line: "Your pick." }, secondOpinionChoices: ["gemini", "gemini-fast"] })).toMatchObject({
    picked: "gemini-fast",
    auto: undefined,
    none: false,
  });
  expect(secondOpinionOf(USABLE)).toMatchObject({ picked: SECOND_AUTO, auto: "gemini", none: false });
  expect(secondOpinionOf({ secondOpinion: { profile: "old", picked: true, line: "Your pick." }, secondOpinionChoices: ["gemini"] })?.choices).toEqual(["gemini", "old"]);
  expect(secondOpinionOf(undefined)).toBeUndefined();
});
