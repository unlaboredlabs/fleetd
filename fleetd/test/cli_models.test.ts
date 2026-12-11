// `fleetd project models`: the lines it prints from ai_picks_get, and the pick each --leads or --agents value sends.
import { expect, test } from "bun:test";
import { modelsLines, pickFlag } from "../src/cli/project.ts";
import type { AiModel } from "../src/shared/contracts.ts";

const MODELS: AiModel[] = [
  { company: "claude", id: "claude-opus-5-5", name: "Opus 5.5", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high" },
  { company: "claude", id: "claude-opus-5-5", name: "Opus 5.5 Fast", fast: true, efforts: ["low", "medium", "high"], defaultEffort: "high" },
  { company: "google", id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["low", "high"], defaultEffort: "high", refused: "Not on your plan." },
];

test("the workspace's picks, Auto saying what it runs on now, then the models a pick may name", () => {
  const view = { leads: { auto: true }, agents: { model: "claude-opus-5-5", fast: true, reasoning: "medium" }, autoLead: { model: "claude-opus-5-5" }, models: MODELS };
  expect(modelsLines(view, false)).toEqual([
    "Leads    Auto: Opus 5.5 now",
    "Agents   Opus 5.5 Fast at medium",
    "",
    "Models:",
    "  Opus 5.5       claude-opus-5-5  low, medium, high, xhigh, max (starts at high)",
    "  Opus 5.5 Fast  claude-opus-5-5  low, medium, high (starts at high)",
    "  Gemini 4 Neon  gemini-4-neon    low, high (starts at high)",
    "  ! Not on your plan.",
  ]);
});

test("a bot's own pick, or the workspace's it follows; a model the list lacks shows by its id", () => {
  const view = { leads: { model: "gpt-5", reasoning: "low" }, agents: { auto: true }, bot: { leads: { model: "gemini-4-neon", reasoning: "low" } }, models: [] };
  expect(modelsLines(view, true)).toEqual([
    "Leads    gemini-4-neon at low (this bot's own)",
    "Agents   Auto: each lead picks for each agent (the workspace's)",
  ]);
});

test("--leads and --agents: auto, workspace on a bot, or a model by short name or id at --reasoning or its own level", () => {
  expect(pickFlag("leads", "AUTO", undefined, MODELS, false)).toEqual({ auto: true });
  expect(pickFlag("agents", "workspace", undefined, MODELS, true)).toBeNull();
  expect(() => pickFlag("agents", "workspace", undefined, MODELS, false)).toThrow("--agents workspace is for a bot");
  expect(pickFlag("leads", "opus 5.5", undefined, MODELS, false)).toEqual({ model: "claude-opus-5-5", reasoning: "high" });
  // An id names the model without fast mode; its short name picks the fast one.
  expect(pickFlag("leads", "claude-opus-5-5", "max", MODELS, false)).toEqual({ model: "claude-opus-5-5", reasoning: "max" });
  expect(pickFlag("agents", "Opus 5.5 Fast", "low", MODELS, true)).toEqual({ model: "claude-opus-5-5", fast: true, reasoning: "low" });
  expect(() => pickFlag("agents", "Opus 5.5 Fast", "max", MODELS, false)).toThrow("Opus 5.5 Fast takes --reasoning low, medium, high, got 'max'");
  expect(() => pickFlag("leads", "sonnet", undefined, MODELS, false)).toThrow("--leads takes auto or a model: Opus 5.5, Opus 5.5 Fast, Gemini 4 Neon");
  expect(() => pickFlag("leads", "sonnet", undefined, [], true)).toThrow("--leads takes auto, workspace or a model: none is connected");
});

test("a model's speeds: listed on its one row, a pick at one named by the model's name and the speed", () => {
  const models: AiModel[] = [
    { company: "claude", id: "claude-opus-5-5", name: "Opus 5.5", speeds: ["fast"], efforts: ["low", "high"], defaultEffort: "high" },
    { company: "openai", id: "gpt-6.2-sol", name: "GPT-6.2 Sol", speeds: ["fast", "ultrafast"], efforts: ["low", "high"], defaultEffort: "high" },
    { company: "openai", id: "gpt-6-luna", name: "GPT-6 Luna", efforts: ["low"], defaultEffort: "low" },
  ];
  const view = { leads: { model: "claude-opus-5-5", fast: true, reasoning: "high" }, agents: { model: "gpt-6.2-sol", ultrafast: true, reasoning: "low" }, models };
  expect(modelsLines(view, false)).toEqual([
    "Leads    Opus 5.5 Fast at high",
    "Agents   GPT-6.2 Sol Ultrafast at low",
    "",
    "Models:",
    "  Opus 5.5     claude-opus-5-5  low, high (starts at high); speeds Standard, Fast (faster costs more)",
    "  GPT-6.2 Sol  gpt-6.2-sol      low, high (starts at high); speeds Standard, Fast, Ultrafast (faster costs more)",
    "  GPT-6 Luna   gpt-6-luna       low (starts at low)",
  ]);
  expect(pickFlag("leads", "Opus 5.5 Fast", undefined, models, false)).toEqual({ model: "claude-opus-5-5", fast: true, reasoning: "high" });
  expect(pickFlag("agents", "gpt-6.2-sol ultrafast", "low", models, false)).toEqual({ model: "gpt-6.2-sol", ultrafast: true, reasoning: "low" });
  expect(pickFlag("agents", "GPT-6.2 Sol", "low", models, false)).toEqual({ model: "gpt-6.2-sol", reasoning: "low" });
  expect(() => pickFlag("agents", "GPT-6 Luna Fast", undefined, models, false)).toThrow("--agents takes auto or a model");
});
