// @vitest-environment happy-dom
// Settings › Bot › Review over a fake hub: an older hub's silence reads Standard, with no Second opinion; a pick saves
// review with project_settings_set and shows at once, its line with its rough cost; Second opinion shows the hub's own
// line and pick; with no profile on another provider, an admin gets Connect Google and a member only the line; a
// refusal says why.
import { expect, it, vi } from "vitest";
import type { ProjectSettings as Settings, ReviewLevel } from "../../../shared/contracts";
import { click } from "../dom.test-util";
import { projectPage, projectSnapshot, SETTINGS } from "./projectPage.test-util";
import { secondOpinionInput, secondOpinionOf, SECOND_AUTO } from "./reviewModel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const AT = "2026-11-09T10:00:00.000Z";
const USABLE: Pick<Settings, "secondOpinion" | "secondOpinionChoices"> = {
  secondOpinion: { profile: "gemini", picked: false, line: "Picked automatically: the strongest coding profile on another provider." },
  secondOpinionChoices: ["gemini", "gemini-fast"],
};
const NONE: Pick<Settings, "secondOpinion" | "secondOpinionChoices"> = {
  secondOpinion: { picked: false, line: "No profile on another provider, so risky PRs get no second opinion." },
  secondOpinionChoices: [],
};

const snapshot = (review: ReviewLevel | undefined, cursor = 1) => projectSnapshot(review === undefined ? {} : { review }, cursor);

let refuse = false;
let admin = true;
let opinion: Pick<Settings, "secondOpinion" | "secondOpinionChoices"> = {};
const page = projectPage({
  answer: (tool) => {
    if (tool === "project_settings_set" && refuse) {
      return Promise.resolve({ ok: false, error: { code: "forbidden", message: "Only a person picks how deeply a bot's PRs are reviewed." } });
    }
    if (tool === "hub_info" && !admin) return Promise.resolve({ ok: true, output: { admin: false, me: { personId: "p-bea", name: "Bea", role: "member", createdAt: AT } } });
    if (tool === "antigravity_status") return Promise.resolve({ ok: true, output: { machines: [], keyIn: [] } });
    if (tool === "mcp_servers_get") return Promise.resolve({ ok: true, output: { global: [], project: [], userServers: true } });
    return undefined;
  },
  settings: () => ({ ...SETTINGS, ...opinion }),
  before: () => {
    refuse = false;
    admin = true;
  },
});
const render = (review: ReviewLevel | undefined, second: Pick<Settings, "secondOpinion" | "secondOpinionChoices"> = {}) => {
  opinion = second;
  return page.render(snapshot(review));
};

const group = () => document.querySelector('[role="group"][aria-label="Review"]');
const pressed = () => [...(group()?.querySelectorAll("button") ?? [])].find((b) => b.getAttribute("aria-pressed") === "true")?.textContent;
const button = (name: string) => [...document.querySelectorAll("button")].find((x) => x.textContent === name);
const second = () => document.querySelector('section[aria-label="Second opinion"]');
const sets = page.sets;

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
