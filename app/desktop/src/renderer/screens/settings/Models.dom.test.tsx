// @vitest-environment happy-dom
// Models: Leads and Agents, each one menu: Auto first, then the models switched on by company, searchable, the lit
// row's reasoning levels at its end (only those it takes), each row its name alone. A bot's start at Workspace's and go
// back to it; a member reads them in words; a pin on a model switched off since keeps running and says so quietly, in
// its own menu only, and one on a company no longer connected says that.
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
/** A model switched off in Settings › AI that a pick still names: ai_picks_get lists it only then. */
const OFF: AiModel = { company: "claude", id: "claude-opus-5", name: "Opus 5", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high", off: true };
/** A model of a company no longer connected that a pick still names. */
const GONE: AiModel = { company: "google", id: "gemini-3-neon", name: "Gemini 3 Neon", efforts: ["low", "medium", "high"], defaultEffort: "high", off: true };

let models: AiModel[];
/** The companies ai_models_get says aren't connected. */
let unconnected: string[];
let role: "owner" | "member";
let workspace: { leads: AiPick; agents: AiPick };
let bot: AiBotPicks;
let restarting: boolean;
/** The bot's lead runs on its pick: ai_picks_get says no restart. */
let noRestart: boolean;
/** The hub's app features. */
let features: string[];

const dom = domRoot({
  before: () => {
    role = "owner";
    models = MODELS;
    unconnected = [];
    workspace = { leads: { auto: true }, agents: { auto: true } };
    bot = {};
    restarting = false;
    noRestart = false;
    features = [];
  },
});

const view = (withBot: boolean): AiPicksGetOutput => ({
  ...workspace,
  ...(withBot ? { bot, ...(noRestart ? {} : restarting ? { leadRestarting: true as const } : { leadRestart: true as const }) } : {}),
  autoLead: { model: "claude-opus-5-5" },
  models: [...models, ...[OFF, GONE].filter((m) => [workspace.leads, workspace.agents].some((p) => "model" in p && p.model === m.id))],
});

const answer = (tool: string, input: unknown) => {
  const ok = (output: unknown) => Promise.resolve({ ok: true as const, output });
  switch (tool) {
    case "hub_info":
      return ok({ version: "0.9.0", protocol: 1, busy: [], admin: role === "owner", me: { personId: "p_aaaaaaaa", name: "Sam", role, createdAt: AT } });
    case "ai_models_get":
      return ok({ canEdit: role === "owner", companies: ["claude", "google", "openai"].map((company) => ({ company, connected: !unconnected.includes(company), source: "fallback", models: [] })) });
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
    fake.push(features.length > 0 ? { t: "state", state: { ...(LIVE as { state: object }).state, features } } as never : LIVE);
    fake.push({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects: [] } } as never);
    await Promise.resolve();
  });
  for (let i = 0; i < 4; i++) await settle();
};

const picker = (label: string): HTMLElement | null => dom.host.querySelector<HTMLElement>(`[data-model-menu][aria-label="${label}"]`);
/** Opens a menu: its rows by name. */
const open = async (label: string): Promise<string[]> => {
  const trigger = picker(label);
  if (trigger === null) throw new Error(`no menu ${label}`);
  await click(trigger);
  await settle();
  return rows().map(nameOf);
};
const rows = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>("[role='option']")];
const must = (el: HTMLElement | undefined): HTMLElement => {
  if (el === undefined) throw new Error("no such row");
  return el;
};
/** A row's name: its first line. */
const nameOf = (o: HTMLElement): string => o.firstElementChild?.firstElementChild?.textContent ?? "";
/** A row's note: its second line, only for a model not offered as it is. */
const hintOf = (o: HTMLElement): string => o.firstElementChild?.children[1]?.textContent ?? "";
const choose = async (label: string, name: string) => {
  await open(label);
  const found = rows().find((o) => nameOf(o) === name);
  if (found === undefined) throw new Error(`no row ${name}`);
  await click(found);
  for (let i = 0; i < 3; i++) await settle();
};
const search = (): HTMLInputElement => {
  const input = document.querySelector<HTMLInputElement>("input[role='combobox']");
  if (input === null) throw new Error("no search");
  return input;
};
const type = async (text: string) => {
  const input = search();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
  await settle();
};
const key = async (k: string) => {
  await act(async () => {
    search().dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
    await Promise.resolve();
  });
  for (let i = 0; i < 3; i++) await settle();
};
const row = (part: string): string => {
  const r = dom.host.querySelector<HTMLElement>(`[data-pick='${part}']`)?.cloneNode(true) as HTMLElement | undefined;
  if (r === undefined) throw new Error(`no ${part} row`);
  r.querySelectorAll("[data-hint]").forEach((h) => h.remove());
  return r.textContent;
};
const headings = () => [...document.querySelectorAll("[role='listbox'] > [role='presentation']")].map((g) => g.textContent);
const sets = (calls: Call[]) => calls.filter((c) => c.tool === "ai_picks_set").map((c) => c.input);

it("lists Auto first, then only the models the hub lists, by company, and pins one at a level the lit row offers", async () => {
  const calls: Call[] = [];
  await render(<WorkspaceModels />, calls);
  // At rest Auto says what it runs on now.
  expect(picker("Leads think with")?.textContent).toBe("Auto · Opus 5.5");
  expect(await open("Leads think with")).toEqual(["Auto", "Opus 5.5", "Opus 5.5 Fast", "Gemini 4 Argon", "GPT-6.2 Luna"]);
  expect(rows().map(hintOf)).toEqual(["", "", "", "", "Refused for this workspace"]);
  expect(headings()).toEqual(["Claude", "Google Antigravity", "OpenAI"]);
  expect(hintOf(must(rows()[4]))).toBe("Refused for this workspace");
  await click(must(rows().find((o) => nameOf(o) === "Gemini 4 Argon")));
  for (let i = 0; i < 3; i++) await settle();
  expect(sets(calls)).toEqual([{ part: "leads", pick: { model: "gemini-4-argon", reasoning: "high" } }]);
  expect(picker("Leads think with")?.textContent).toBe("Gemini 4 Argon · high");
  // Opened again, the pick is the lit row, its levels only the three it takes.
  await open("Leads think with");
  const levels = [...document.querySelectorAll<HTMLButtonElement>("[role='option'][aria-selected='true'] button")];
  expect(levels.map((b) => [b.textContent, b.getAttribute("aria-pressed")])).toEqual([
    ["low", "false"],
    ["medium", "false"],
    ["high", "true"],
  ]);
  await click(must(levels[0]));
  for (let i = 0; i < 3; i++) await settle();
  expect(sets(calls).at(-1)).toEqual({ part: "leads", pick: { model: "gemini-4-argon", reasoning: "low" } });
});

it("keeps the reasoning level, the nearest the new model takes, when the model changes", async () => {
  workspace = { ...workspace, agents: { model: "claude-opus-5-5", reasoning: "max" } };
  const calls: Call[] = [];
  await render(<WorkspaceModels />, calls);
  await choose("Agents think with", "Gemini 4 Argon");
  expect(sets(calls)).toEqual([{ part: "agents", pick: { model: "gemini-4-argon", reasoning: "high" } }]);
  await choose("Agents think with", "Opus 5.5 Fast");
  expect(sets(calls).at(-1)).toEqual({ part: "agents", pick: { model: "claude-opus-5-5", fast: true, reasoning: "high" } });
});

it("searches by name or company, and picks with the keys at a level moved with the arrows", async () => {
  const calls: Call[] = [];
  await render(<WorkspaceModels />, calls);
  await open("Leads think with");
  await type("google");
  expect(rows().map(nameOf)).toEqual(["Gemini 4 Argon"]);
  await type("nothing like it");
  expect(rows()).toEqual([]);
  expect(document.querySelector("[role='listbox']")?.textContent).toBe("No model matches “nothing like it”");
  await type("fast");
  expect(rows().map(nameOf)).toEqual(["Opus 5.5 Fast"]);
  await type("");
  // Auto is lit (the pick); down to Opus 5.5, its level down one from high, and Enter.
  await key("ArrowDown");
  await key("ArrowLeft");
  await key("Enter");
  expect(sets(calls)).toEqual([{ part: "leads", pick: { model: "claude-opus-5-5", reasoning: "medium" } }]);
  expect(document.querySelector("[role='listbox']")).toBeNull();
});

it("shows a member the picks in words, no menus", async () => {
  role = "member";
  workspace = { ...workspace, leads: { model: "claude-opus-5-5", reasoning: "xhigh" } };
  await render(<WorkspaceModels />);
  expect(picker("Leads think with")).toBeNull();
  expect(row("leads")).toBe("LeadsOpus 5.5 · xhigh reasoning");
  expect(row("agents")).toBe("AgentsAuto · lead picks");
});

it("keeps a pin on a model switched off since, saying so quietly, and lets its level change", async () => {
  workspace = { ...workspace, leads: { model: "claude-opus-5", reasoning: "high" } };
  const calls: Call[] = [];
  await render(<WorkspaceModels />, calls);
  expect(picker("Leads think with")?.textContent).toBe("Opus 5 · high");
  expect(row("leads")).toContain("Off in Settings › AI · still runs here");
  expect(dom.host.querySelector("[data-pick='leads'] [role='alert']")).toBeNull();
  // Under Claude's own heading, not a second one after OpenAI.
  expect(await open("Leads think with")).toEqual(["Auto", "Opus 5.5", "Opus 5.5 Fast", "Opus 5", "Gemini 4 Argon", "GPT-6.2 Luna"]);
  expect(headings()).toEqual(["Claude", "Google Antigravity", "OpenAI"]);
  expect(hintOf(must(rows().find((o) => nameOf(o) === "Opus 5")))).toBe("Off in Settings › AI · still runs here");
  await key("ArrowRight");
  await key("Enter");
  expect(sets(calls)).toEqual([{ part: "leads", pick: { model: "claude-opus-5", reasoning: "xhigh" } }]);
  // Agents' menu doesn't offer it: the hub would refuse a new pick on it.
  expect(await open("Agents think with")).not.toContain("Opus 5");
});

it("says a pin's company isn't connected, rather than that its model is off, as Settings › AI says", async () => {
  models = MODELS.filter((m) => m.company !== "google");
  unconnected = ["google"];
  workspace = { ...workspace, leads: { model: "gemini-3-neon", reasoning: "high" } };
  await render(<WorkspaceModels />);
  expect(row("leads")).toContain("Google Antigravity isn't connected");
  await open("Leads think with");
  expect(hintOf(must(rows().find((o) => nameOf(o) === "Gemini 3 Neon")))).toBe("Google Antigravity isn't connected");
});

it("says a pin is off when its company is connected with every model switched off", async () => {
  models = MODELS.filter((m) => m.company !== "google");
  workspace = { ...workspace, leads: { model: "gemini-3-neon", reasoning: "high" } };
  await render(<WorkspaceModels />);
  expect(row("leads")).toContain("Off in Settings › AI · still runs here");
  await open("Leads think with");
  expect(hintOf(must(rows().find((o) => nameOf(o) === "Gemini 3 Neon")))).toBe("Off in Settings › AI · still runs here");
});

it("gives a bot Workspace's first, its own pin, and back to the workspace's", async () => {
  workspace = { ...workspace, agents: { model: "claude-opus-5-5", reasoning: "high" } };
  const calls: Call[] = [];
  await render(<BotModels projectRef={BOT} />, calls);
  expect(picker("Agents think with")?.textContent).toBe("Workspace's");
  expect((await open("Agents think with")).slice(0, 2)).toEqual(["Workspace's", "Auto"]);
  expect(hintOf(must(rows()[0]))).toBe("");
  await click(must(rows()[1]));
  for (let i = 0; i < 3; i++) await settle();
  expect(sets(calls)).toEqual([{ ...BOT, part: "agents", pick: { auto: true } }]);
  expect(picker("Agents think with")?.textContent).toBe("Auto · lead picks");
  await choose("Agents think with", "Workspace's");
  expect(sets(calls).at(-1)).toEqual({ ...BOT, part: "agents", pick: null });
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
it("a bot whose lead has no restart ahead reads its picks alone, without profiles_list", async () => {
  noRestart = true;
  features = ["settings_quick"];
  const calls: Call[] = [];
  await render(<BotModels projectRef={BOT} />, calls);
  expect(row("leads")).not.toContain("Restarts after its turn");
  // A hub from before ai_picks_get said restarts says them only in profiles_list: a bigger, slower read.
  expect(calls.map((c) => c.tool)).not.toContain("profiles_list");
});

/** As a hub with speeds lists them: one row per model, its faster speeds on it. */
const SPED: AiModel[] = [
  { company: "claude", id: "claude-opus-5-5", name: "Opus 5.5", speeds: ["fast"], efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high" },
  { company: "claude", id: "claude-sonnet-5-5", name: "Sonnet 5.5", efforts: ["low", "medium", "high"], defaultEffort: "high" },
  { company: "openai", id: "gpt-6.2-sol", name: "GPT-6.2 Sol", speeds: ["fast", "ultrafast"], efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high" },
];
/** The lit row's speed buttons: each word and whether it is pressed. */
const speedButtons = (): [string, string | null][] =>
  [...document.querySelectorAll<HTMLButtonElement>("[role='option'] [data-speeds] button")].map((b) => [b.textContent, b.getAttribute("aria-pressed")]);
const hover = async (name: string) => {
  await act(async () => {
    must(rows().find((o) => nameOf(o) === name)).dispatchEvent(new PointerEvent("pointermove", { bubbles: true }));
    await Promise.resolve();
  });
  await settle();
};

it("a model's speeds are a choice on its one row: the lit row offers them and says Fast costs more, and the pick says its speed", async () => {
  models = SPED;
  const calls: Call[] = [];
  await render(<WorkspaceModels />, calls);
  expect(await open("Agents think with")).toEqual(["Auto", "Opus 5.5", "Sonnet 5.5", "GPT-6.2 Sol"]);
  // At rest no row says anything about speed.
  expect(rows().map(hintOf)).toEqual(["", "", "", ""]);
  await hover("Opus 5.5");
  expect(speedButtons()).toEqual([["Fast", "false"]]);
  expect(hintOf(must(rows()[1]))).toBe("Fast costs more");
  await hover("Sonnet 5.5");
  expect(speedButtons()).toEqual([]);
  expect(rows().map(hintOf)).toEqual(["", "", "", ""]);
  await hover("Opus 5.5");
  await click(must(document.querySelector<HTMLElement>("[data-speeds] button") ?? undefined));
  expect(speedButtons()).toEqual([["Fast", "true"]]);
  // A level picks the model at it, at the speed the row stands at.
  await click(must([...document.querySelectorAll<HTMLElement>("[role='option'] button")].find((b) => b.textContent === "medium")));
  for (let i = 0; i < 3; i++) await settle();
  expect(sets(calls)).toEqual([{ part: "agents", pick: { model: "claude-opus-5-5", fast: true, reasoning: "medium" } }]);
  expect(picker("Agents think with")?.textContent).toBe("Opus 5.5 · Fast · medium");
  expect(row("agents")).toContain("Opus 5.5 · Fast · medium");
  // Opened again: the pick's row stands at Fast; pressed again it is back to Standard.
  await open("Agents think with");
  expect(speedButtons()).toEqual([["Fast", "true"]]);
  await click(must(document.querySelector<HTMLElement>("[data-speeds] button") ?? undefined));
  await key("Enter");
  expect(sets(calls).at(-1)).toEqual({ part: "agents", pick: { model: "claude-opus-5-5", reasoning: "medium" } });
  expect(picker("Agents think with")?.textContent).toBe("Opus 5.5 · medium");
});

it("Shift+arrows step a row's speed, Standard, Fast, Ultrafast, and another model starts at Standard", async () => {
  models = SPED;
  workspace = { ...workspace, leads: { model: "claude-opus-5-5", fast: true, reasoning: "high" } };
  const calls: Call[] = [];
  await render(<WorkspaceModels />, calls);
  await open("Leads think with");
  await type("sol");
  expect(rows().map(nameOf)).toEqual(["GPT-6.2 Sol"]);
  expect(hintOf(must(rows()[0]))).toBe("Faster costs more");
  expect(speedButtons()).toEqual([
    ["Fast", "false"],
    ["Ultrafast", "false"],
  ]);
  const shift = async (k: string) => {
    await act(async () => {
      search().dispatchEvent(new KeyboardEvent("keydown", { key: k, shiftKey: true, bubbles: true }));
      await Promise.resolve();
    });
    await settle();
  };
  await shift("ArrowRight");
  await shift("ArrowRight");
  await shift("ArrowRight");
  expect(speedButtons()).toEqual([
    ["Fast", "false"],
    ["Ultrafast", "true"],
  ]);
  await key("Enter");
  expect(sets(calls)).toEqual([{ part: "leads", pick: { model: "gpt-6.2-sol", ultrafast: true, reasoning: "high" } }]);
  expect(picker("Leads think with")?.textContent).toBe("GPT-6.2 Sol · Ultrafast · high");
});

it("an Ultrafast pick on a model that offers only Fast here says it runs in Fast", async () => {
  models = SPED.map((m) => (m.id === "gpt-6.2-sol" ? { ...m, speeds: ["fast"] } : m));
  workspace = { ...workspace, agents: { model: "gpt-6.2-sol", ultrafast: true, reasoning: "high" } };
  await render(<WorkspaceModels />);
  expect(row("agents")).toContain("Ultrafast runs only on the workspace's OpenAI API key; this runs in Fast.");
});

it("a Fast or Ultrafast pin made before shows on its model's one row, and a new level keeps its speed", async () => {
  models = SPED;
  workspace = { ...workspace, leads: { model: "claude-opus-5-5", fast: true, reasoning: "high" }, agents: { model: "gpt-6.2-sol", ultrafast: true, reasoning: "high" } };
  const calls: Call[] = [];
  await render(<WorkspaceModels />, calls);
  expect(picker("Leads think with")?.textContent).toBe("Opus 5.5 · Fast · high");
  expect(picker("Agents think with")?.textContent).toBe("GPT-6.2 Sol · Ultrafast · high");
  // One row per model: no second Opus 5.5 said to be off.
  expect(await open("Leads think with")).toEqual(["Auto", "Opus 5.5", "Sonnet 5.5", "GPT-6.2 Sol"]);
  expect(rows().map(hintOf)).not.toContain("Off in Settings › AI · still runs here");
  await key("Escape");
  await open("Agents think with");
  expect(speedButtons()).toEqual([
    ["Fast", "false"],
    ["Ultrafast", "true"],
  ]);
  await click(must([...document.querySelectorAll<HTMLElement>("[role='option'] button")].find((b) => b.textContent === "medium")));
  for (let i = 0; i < 3; i++) await settle();
  expect(sets(calls)).toEqual([{ part: "agents", pick: { model: "gpt-6.2-sol", ultrafast: true, reasoning: "medium" } }]);
  expect(picker("Agents think with")?.textContent).toBe("GPT-6.2 Sol · Ultrafast · medium");
});
