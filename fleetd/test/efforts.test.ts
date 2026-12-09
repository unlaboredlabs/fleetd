// Which reasoning levels each model takes (shared/efforts.ts): the hub lists them per model, and agy is handed one its
// model takes, the nearest below when a profile names one it lacks.
import { expect, test } from "bun:test";
import { ANTIGRAVITY_MODELS, BUILTIN_MODELS, OPENAI_MODELS } from "../src/hub/projects/profiles.ts";
import * as agy from "../src/node/runner/antigravity_spec.ts";
import * as fx from "../src/node/runner/fx_spec.ts";
import type { ProfilesListOutput } from "../src/shared/contracts.ts";
import { EFFORTS, effortOn, effortsOf } from "../src/shared/efforts.ts";
import { key, kit } from "./work-kit.ts";

test("each model offers only the levels its runner takes: agy's thought_level, fx's effort, Claude Code's --effort", () => {
  // agy 1.5.27's thought_level options for each, and Google's table (aistudio.google.com/docs/thinking): no max.
  expect(effortsOf("gemini-4-neon")).toEqual(["low", "medium", "high", "xhigh"]);
  expect(effortsOf("gemini-4-hydrogen")).toEqual(["low", "medium", "high", "xhigh"]);
  expect(effortsOf("gemini-4-argon")).toEqual(["low", "medium", "high"]);
  expect(effortsOf("gemini-3.8-flash")).toEqual(["low", "medium", "high"]);
  expect(effortsOf("antigravity/gemini-4-neon")).toEqual(["low", "medium", "high", "xhigh"]);
  // Claude through agy: its thought_level stops at high.
  expect(effortsOf("antigravity/claude-opus-5-5")).toEqual(["low", "medium", "high"]);
  // Every OpenAI model fx 0.0.18 lists takes low to max; every Claude model takes all five.
  for (const [id] of [...OPENAI_MODELS, ...BUILTIN_MODELS]) expect(effortsOf(id)).toEqual(EFFORTS);
  expect(effortsOf("openai/gpt-7")).toEqual(EFFORTS);
  // Every Gemini model fleetd lists offers at least low to high.
  for (const [id] of ANTIGRAVITY_MODELS) expect(effortsOf(id).slice(0, 3)).toEqual(["low", "medium", "high"]);
});

test("a level the model lacks runs the nearest below it takes; one it has runs as it is", () => {
  expect(effortOn("gemini-4-neon", "max")).toBe("xhigh");
  expect(effortOn("gemini-4-neon", "xhigh")).toBe("xhigh");
  expect(effortOn("gemini-4-argon", "max")).toBe("high");
  expect(effortOn("gemini-4-argon", "xhigh")).toBe("high");
  expect(effortOn("gemini-4-argon", "low")).toBe("low");
  expect(effortOn("claude-opus-5-5", "max")).toBe("max");
  expect(effortOn("gpt-6-luna", "max")).toBe("max");
});

test("agy's spec carries the level its model takes, so agy never ignores it and runs the model's default", () => {
  const base = { cwd: "/w", addDirs: [], mcpConfig: '{"mcpServers":{}}', auth: { kind: "signin" } as const, approval: false, deny: [], allow: [], ask: [], stateFile: "/s" };
  expect(agy.spec({ ...base, model: "gemini-4-argon", effort: "xhigh" }).effort).toBe("high");
  expect(agy.spec({ ...base, model: "gemini-4-neon", effort: "max" }).effort).toBe("xhigh");
  expect(agy.spec({ ...base, model: "gemini-4-neon", effort: "medium" }).effort).toBe("medium");
  expect(agy.spec({ ...base, model: "antigravity/claude-opus-5-5", effort: "max" })).toMatchObject({ model: "claude-opus-5-5", effort: "high" });
  // fx takes each of fleetd's levels as it is.
  expect(fx.thinking("max")).toBe("max");
});

test("profiles_list gives each model its own levels, beside every level for older apps", async () => {
  const k = kit();
  const listed = await k.ok<ProfilesListOutput>(key("read"), "profiles_list", {});
  expect(listed.efforts).toEqual(EFFORTS);
  const of = (id: string) => listed.models.find((m) => m.id === id)?.efforts;
  expect(of("gemini-4-neon")).toEqual(["low", "medium", "high", "xhigh"]);
  expect(of("gemini-4-argon")).toEqual(["low", "medium", "high"]);
  expect(of("gpt-6.2-sol")).toEqual(EFFORTS);
  expect(of("claude-opus-5-5")).toEqual(EFFORTS);
  expect(listed.models.every((m) => m.efforts !== undefined && m.efforts.length > 0)).toBe(true);
});
