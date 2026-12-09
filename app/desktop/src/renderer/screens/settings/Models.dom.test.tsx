// @vitest-environment happy-dom
// Models: Leads and Agents, Auto until an admin pins a model, then a reasoning picker beside it that offers only the
// levels that model takes. A bot's start at Workspace's and go back to it; a member reads them in words.
import { act } from "react";
import { expect, it, vi } from "vitest";
import type { AiBotPicks, AiModel, AiPick, AiPicksGetOutput } from "../../../shared/contracts";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { click, domRoot, fakeHub, LIVE, settle, type Call } from "../dom.test-util";
import { BotModels, WorkspaceModels } from "./Models";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const AT = "2026-12-09T10:00:00.000Z";
const BOT = { machineId: "devbox", projectId: "acme" };
const MODELS: AiModel[] = [
  { company: "claude", id: "claude-opus-5-5", name: "Opus 5.5", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high" },
  { company: "claude", id: "claude-opus-5-5", fast: true, name: "Opus 5.5 Fast", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high" },
  { company: "google", id: "gemini-4-argon", name: "Gemini 4 Argon", efforts: ["low", "medium", "high"], defaultEffort: "high" },
  { company: "openai", id: "gpt-6.2-luna", name: "GPT-6.2 Luna", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high", refused: "Your plan doesn't include this model." },
];

let role: "owner" | "member";
let workspace: { leads: AiPick; agents: AiPick };
let bot: AiBotPicks;
let restarting: boolean;

const dom = domRoot({
  before: () => {
    role = "owner";
    workspace = { leads: { auto: true }, agents: { auto: true } };
    bot = {};
    restarting = false;
  },
});

const view = (withBot: boolean): AiPicksGetOutput => ({
  ...workspace,
  ...(withBot ? { bot, ...(restarting ? { leadRestarting: true as const } : { leadRestart: true as const }) } : {}),
  autoLead: { model: "claude-opus-5-5" },
  models: MODELS,
});

const answer = (tool: string, input: unknown) => {
  const ok = (output: unknown) => Promise.resolve({ ok: true as const, output });
  switch (tool) {
    case "hub_info":
      return ok({ version: "0.9.0", protocol: 1, busy: [], admin: role === "owner", me: { personId: "p_aaaaaaaa", name: "Sam", role, createdAt: AT } });
    case "ai_picks_get":
      return ok(view((input as { projectId?: string }).projectId !== undefined));
    case "ai_picks_set": {
      const i = input as { projectId?: string; part: "leads" | "agents"; pick: AiPick | null };
      if (i.projectId === undefined) workspace = { ...workspace, [i.part]: i.pick ?? { auto: true } };
      else if (i.pick === null) {
        const { [i.part]: _gone, ...rest } = bot;
        bot = rest;
      } else bot = { ...bot, [i.part]: i.pick };
      return ok({ ...view(i.projectId !== undefined), next: "ok" });
    }
    case "profiles_list":
      // An older hub said the restart here; this one says it on ai_picks_get.
      return ok({ profiles: [], models: [] });
    case "project_set":
      restarting = (input as { leadRestart?: boolean }).leadRestart === true;
      return ok({});
    default:
      return Promise.resolve({ ok: false as const, error: { code: "not_found", message: `${tool} isn't faked` } });
  }
};

const render = async (node: React.ReactNode, calls: Call[] = []) => {
  const fake = fakeHub(answer, calls);
  await act(async () => {
    dom.root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(fake.hub)}>{node}</DataProvider>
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
const options = async (label: string): Promise<HTMLElement[]> => {
  const trigger = picker(label);
  if (trigger === null) throw new Error(`no picker ${label}`);
  await act(async () => {
    trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    trigger.click();
    await Promise.resolve();
  });
  await settle();
  return [...document.querySelectorAll<HTMLElement>("[role='option']")];
};
const choose = async (label: string, option: string) => {
  const found = (await options(label)).find((o) => o.textContent === option);
  if (found === undefined) throw new Error(`no option ${option}`);
  await click(found);
  for (let i = 0; i < 3; i++) await settle();
};
/** The open picker's `i`th option. */
const nth = (i: number): HTMLElement => {
  const o = document.querySelectorAll<HTMLElement>("[role='option']")[i];
  if (o === undefined) throw new Error(`no option ${i}`);
  return o;
};
const row = (part: string): string => {
  const r = dom.host.querySelector<HTMLElement>(`[data-pick='${part}']`)?.cloneNode(true) as HTMLElement | undefined;
  if (r === undefined) throw new Error(`no ${part} row`);
  r.querySelectorAll("[data-hint]").forEach((h) => h.remove());
  return r.textContent;
};

it("starts on Auto with no reasoning picker, then pins a model with the levels it takes", async () => {
  const calls: Call[] = [];
  await render(<WorkspaceModels />, calls);
  // At rest Auto says what it runs on now.
  expect(picker("Leads think with")?.textContent).toBe("Auto · Opus 5.5");
  expect(picker("Leads' reasoning")).toBeNull();
  const listed = (await options("Leads think with")).map((o) => [o.textContent, o.getAttribute("aria-disabled") === "true"]);
  expect(listed).toEqual([
    ["Auto · Opus 5.5", false],
    ["Opus 5.5", false],
    ["Opus 5.5 Fast", false],
    ["Gemini 4 Argon", false],
    ["GPT-6.2 Luna · Refused", false],
  ]);
  await click(nth(3));
  for (let i = 0; i < 3; i++) await settle();
  expect(calls.find((c) => c.tool === "ai_picks_set")?.input).toEqual({ part: "leads", pick: { model: "gemini-4-argon", reasoning: "high" } });
  expect(picker("Leads think with")?.textContent).toBe("Gemini 4 Argon");
  expect((await options("Leads' reasoning")).map((o) => o.textContent)).toEqual(["Low reasoning", "Medium reasoning", "High reasoning"]);
  await click(nth(0));
  for (let i = 0; i < 3; i++) await settle();
  expect(calls.filter((c) => c.tool === "ai_picks_set").at(-1)?.input).toEqual({ part: "leads", pick: { model: "gemini-4-argon", reasoning: "low" } });
});

it("keeps the reasoning level, the nearest the new model takes, when the model changes", async () => {
  workspace = { ...workspace, agents: { model: "claude-opus-5-5", reasoning: "max" } };
  const calls: Call[] = [];
  await render(<WorkspaceModels />, calls);
  await choose("Agents think with", "Gemini 4 Argon");
  expect(calls.find((c) => c.tool === "ai_picks_set")?.input).toEqual({ part: "agents", pick: { model: "gemini-4-argon", reasoning: "high" } });
  await choose("Agents think with", "Opus 5.5 Fast");
  expect(calls.filter((c) => c.tool === "ai_picks_set").at(-1)?.input).toEqual({ part: "agents", pick: { model: "claude-opus-5-5", fast: true, reasoning: "high" } });
});

it("shows a member the picks in words, no pickers", async () => {
  role = "member";
  workspace = { ...workspace, leads: { model: "claude-opus-5-5", reasoning: "xhigh" } };
  await render(<WorkspaceModels />);
  expect(picker("Leads think with")).toBeNull();
  expect(row("leads")).toBe("LeadsOpus 5.5 · Extra high reasoning");
  expect(row("agents")).toBe("AgentsAuto · lead picks");
});

it("gives a bot Workspace's first, its own pin, and back to the workspace's", async () => {
  workspace = { ...workspace, agents: { model: "claude-opus-5-5", reasoning: "high" } };
  const calls: Call[] = [];
  await render(<BotModels projectRef={BOT} />, calls);
  expect(picker("Agents think with")?.textContent).toBe("Workspace's");
  expect((await options("Agents think with"))[0]?.textContent).toBe("Workspace's · Opus 5.5 · High reasoning");
  await click(nth(1));
  for (let i = 0; i < 3; i++) await settle();
  expect(calls.find((c) => c.tool === "ai_picks_set")?.input).toEqual({ ...BOT, part: "agents", pick: { auto: true } });
  expect(picker("Agents think with")?.textContent).toBe("Auto · lead picks");
  await choose("Agents think with", "Workspace's · Opus 5.5 · High reasoning");
  expect(calls.filter((c) => c.tool === "ai_picks_set").at(-1)?.input).toEqual({ ...BOT, part: "agents", pick: null });
  expect(picker("Agents think with")?.textContent).toBe("Workspace's");
});

it("restarts a bot's lead now from its Lead row, then says it waits on its turn", async () => {
  const calls: Call[] = [];
  await render(<BotModels projectRef={BOT} />, calls);
  const restart = [...dom.host.querySelectorAll<HTMLButtonElement>("[data-pick='leads'] button")].find((b) => b.textContent === "Restart lead");
  if (restart === undefined) throw new Error("no Restart lead");
  await click(restart);
  for (let i = 0; i < 3; i++) await settle();
  expect(calls.find((c) => c.tool === "project_set")?.input).toEqual({ ...BOT, leadRestart: true });
  expect(row("leads")).toContain("Restarts after its turn");
});
