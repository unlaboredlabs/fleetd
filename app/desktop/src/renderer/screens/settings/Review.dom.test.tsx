// @vitest-environment happy-dom
// Review's second opinion: the same model picker as Models. Auto says what fleetd picked; a pinned model gets a
// reasoning picker; the hub's line shows under the row only when something stands in the way.
import { act } from "react";
import { expect, it, vi } from "vitest";
import type { AiModel, ProjectSettings, SecondOpinion } from "../../../shared/contracts";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { button, click, domRoot, fakeHub, LIVE, settle, type Call } from "../dom.test-util";
import { ReviewSetting } from "./Review";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const AT = "2026-12-09T10:00:00.000Z";
const BOT = { machineId: "devbox", projectId: "acme" };
const MODELS: AiModel[] = [
  { company: "google", id: "gemini-4-argon", name: "Gemini 4 Argon", efforts: ["low", "medium", "high"], defaultEffort: "high" },
  { company: "claude", id: "claude-opus-5-5", name: "Opus 5.5", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high" },
];
const AUTO: SecondOpinion = { model: "gemini-4-argon", reasoning: "high", modelName: "Gemini 4 Argon", picked: false, line: "Picked automatically: Gemini 4 Argon, the strongest on Google Antigravity, as the reviewer runs on Claude." };

const dom = domRoot({});

const answer = (tool: string) => {
  const ok = (output: unknown) => Promise.resolve({ ok: true as const, output });
  if (tool === "hub_info") return ok({ version: "0.9.0", protocol: 1, busy: [], admin: true, me: { personId: "p_aaaaaaaa", name: "Sam", role: "owner", createdAt: AT } });
  if (tool === "project_settings_set") return ok({});
  return Promise.resolve({ ok: false as const, error: { code: "not_found", message: `${tool} isn't faked` } });
};

const render = async (second: SecondOpinion, models: AiModel[] = MODELS, calls: Call[] = []) => {
  const fake = fakeHub(answer, calls);
  const settings = { secondOpinion: second, secondOpinionModels: models } as unknown as ProjectSettings;
  await act(async () => {
    dom.root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(fake.hub)}>
          <ReviewSetting projectRef={BOT} level="auto" settings={settings} />
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    fake.push(LIVE);
    fake.push({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects: [] } } as never);
    await Promise.resolve();
  });
  for (let i = 0; i < 4; i++) await settle();
};

const picker = (label: string): HTMLElement | null => dom.host.querySelector<HTMLElement>(`[role='combobox'][aria-label="${label}"]`);
const choose = async (label: string, option: string) => {
  const trigger = picker(label);
  if (trigger === null) throw new Error(`no picker ${label}`);
  await act(async () => {
    trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    trigger.click();
    await Promise.resolve();
  });
  await settle();
  const found = [...document.querySelectorAll<HTMLElement>("[role='option']")].find((o) => o.textContent === option);
  if (found === undefined) throw new Error(`no option ${option}`);
  await click(found);
  for (let i = 0; i < 3; i++) await settle();
};
/** The row's words at rest: its hover left out. */
const row = (): string => {
  const r = dom.host.querySelector<HTMLElement>("[data-second-opinion]")?.cloneNode(true) as HTMLElement | undefined;
  if (r === undefined) throw new Error("no Second opinion row");
  r.querySelectorAll("[data-hint]").forEach((h) => h.remove());
  return r.textContent;
};

it("says what Auto runs on, then pins a model with its reasoning", async () => {
  const calls: Call[] = [];
  await render(AUTO, MODELS, calls);
  expect(picker("Second opinion")?.textContent).toBe("Auto · Gemini 4 Argon");
  expect(picker("Second opinion's reasoning")).toBeNull();
  // fleetd's own pick explains itself in the hover only.
  expect(row()).not.toContain("Picked automatically");
  await choose("Second opinion", "Opus 5.5");
  expect(calls.find((c) => c.tool === "project_settings_set")?.input).toEqual({ ...BOT, reviewSecondOpinionModel: { model: "claude-opus-5-5", reasoning: "high" } });
  expect(picker("Second opinion")?.textContent).toBe("Opus 5.5");
  expect(picker("Second opinion's reasoning")?.textContent).toBe("High reasoning");
});

it("goes back to Auto from a person's pick", async () => {
  const calls: Call[] = [];
  await render({ model: "claude-opus-5-5", reasoning: "max", modelName: "Opus 5.5", picked: true, line: "Your pick." }, MODELS, calls);
  expect(picker("Second opinion")?.textContent).toBe("Opus 5.5");
  expect(picker("Second opinion's reasoning")?.textContent).toBe("Max reasoning");
  await choose("Second opinion", "Auto");
  expect(calls.find((c) => c.tool === "project_settings_set")?.input).toEqual({ ...BOT, reviewSecondOpinionAuto: true });
});

it("says under the row when a person's pick can't be used now, and Auto drops it", async () => {
  const calls: Call[] = [];
  await render({ ...AUTO, line: "Your pick Opus 5.5 can't be used now, so fleetd picked Gemini 4 Argon, the strongest on Google Antigravity, as no other company has a usable one." }, MODELS, calls);
  expect(row()).toContain("Your pick Opus 5.5 can't be used now");
  expect(picker("Second opinion")?.textContent).toBe("Auto · Gemini 4 Argon");
  // Auto shows, yet picking it is what drops the person's pick for good.
  await choose("Second opinion", "Auto · Gemini 4 Argon");
  expect(calls.find((c) => c.tool === "project_settings_set")?.input).toEqual({ ...BOT, reviewSecondOpinionAuto: true });
});

it("sends nothing when Auto is picked again while it is fleetd's own pick", async () => {
  const calls: Call[] = [];
  await render(AUTO, MODELS, calls);
  await choose("Second opinion", "Auto · Gemini 4 Argon");
  expect(calls.some((c) => c.tool === "project_settings_set")).toBe(false);
});

it("offers Connect when no model can give one", async () => {
  await render({ picked: false, line: "No model can give one, so risky PRs get no second opinion." }, []);
  expect(picker("Second opinion")).toBeNull();
  expect(row()).toContain("No model can give one");
  expect(button("Connect")).toBeTruthy();
});
