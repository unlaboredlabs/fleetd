// A profile's Reasoning choices: the levels its model takes, from the hub's list for it, else (an older hub) the app's
// own table; and the level saved, never one the model lacks.
import { describe, expect, it } from "vitest";
import type { Profile, ProfileModel } from "../../../shared/contracts";
import { createInput, effortChoices, effortOnModel, runsLine, updateInput } from "./profilesModel";

const MODELS: ProfileModel[] = [
  { id: "claude-opus-5-5", displayName: "Claude Opus 5.5", fast: true, efforts: ["low", "medium", "high", "xhigh", "max"] },
  { id: "gemini-4-neon", displayName: "Gemini 4 Neon (Antigravity)", fast: false, efforts: ["low", "medium", "high", "xhigh"] },
  { id: "gemini-4-argon", displayName: "Gemini 4 Argon (Antigravity)", fast: false, efforts: ["low", "medium", "high"] },
];

describe("a profile's reasoning levels", () => {
  it("are the hub's list for its model, else the app's own", () => {
    expect(effortChoices(MODELS, "gemini-4-neon")).toEqual(["low", "medium", "high", "xhigh"]);
    expect(effortChoices(MODELS, "gemini-4-argon")).toEqual(["low", "medium", "high"]);
    // An older hub lists none: the app's own table.
    const old = MODELS.map(({ efforts: _, ...m }) => m);
    expect(effortChoices(old, "gemini-4-neon")).toEqual(["low", "medium", "high", "xhigh"]);
    expect(effortChoices(old, "gemini-3.8-flash")).toEqual(["low", "medium", "high"]);
    expect(effortChoices(old, "gpt-6.2-sol")).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  it("runs a level the model lacks at the nearest below, and saves that", () => {
    expect(effortOnModel(MODELS, "gemini-4-neon", "max")).toBe("xhigh");
    expect(effortOnModel(MODELS, "gemini-4-argon", "xhigh")).toBe("high");
    expect(effortOnModel(MODELS, "claude-opus-5-5", "max")).toBe("max");
    // Extra high picked on Neon, then the model moved to Argon: saved at High.
    expect(createInput(MODELS, { name: "g", model: "gemini-4-argon", effort: "xhigh", fast: false }).effort).toBe("high");
    const saved = { id: 4, name: "g", model: "gemini-4-neon", effort: "max", fast: false } as Profile;
    expect(runsLine(MODELS, saved)).toBe("Gemini 4 Neon · extra high effort");
    expect(updateInput(MODELS, saved, { name: "g", model: "gemini-4-neon", effort: "max", fast: false })).toEqual({ id: 4, effort: "xhigh" });
  });

  it("on a Claude model a workspace's API key lists, are Claude Code's own: no Extra high on Opus 4.6, none on Haiku 4.5", () => {
    const api: ProfileModel[] = [
      { id: "claude-opus-4-6", displayName: "Claude Opus 4.6", fast: false },
      { id: "claude-haiku-4-5-20251001", displayName: "Claude Haiku 4.5", fast: false },
    ];
    expect(effortChoices(api, "claude-opus-4-6")).toEqual(["low", "medium", "high", "max"]);
    expect(effortOnModel(api, "claude-opus-4-6", "xhigh")).toBe("high");
    expect(effortChoices(api, "claude-haiku-4-5-20251001")).toEqual([]);
    // No level to show where the model has none.
    expect(runsLine(api, { model: "claude-haiku-4-5-20251001", effort: "high", fast: false })).toBe("Claude Haiku 4.5");
  });
});
