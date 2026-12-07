// Get started's model: which step is open and how many are left, for both paths; GitHub's way back; a last push and a
// teammate's bot in words; a machine whose claude is logged out.
import { describe, expect, it } from "vitest";
import type { Profile } from "../../../shared/contracts";
import {
  claudeStepOf,
  profilePlan,
  startingDefault,
  STARTING_NOTE,
} from "./model";


/** A profile as profiles_list answers it: Claude at high, set when the workspace began, unless said. */
const profile = (p: Partial<Profile> & Pick<Profile, "id" | "name">): Profile => ({
  default: false,
  effort: "high",
  fast: false,
  model: "claude-opus-5-5",
  note: "",
  updatedAt: "2026-11-18T00:00:00.000Z",
  ...p,
});

describe("the Claude step", () => {
  const facts = { hubKey: false, leadsRunOn: "machine_login", ready: null, hosted: true, joined: false, provider: "fleetd's computers", login: null } as const;

  it("on fleetd's computers with no Claude account is open, bought or not yet, never ticked for the computers alone (G1)", () => {
    expect(claudeStepOf(facts)).toEqual({ at: "account", provider: "fleetd's computers" });
    expect(claudeStepOf({ ...facts, leadsRunOn: undefined })).toEqual({ at: "account", provider: "fleetd's computers" });
    expect(claudeStepOf({ ...facts, leadsRunOn: "refused" })).toEqual({ at: "account", provider: "fleetd's computers" });
  });
});

describe("the model step", () => {
  it("puts the workspace on the model picked only while its default is the one it started with; else only the new bot", () => {
    const models = [{ id: "claude-opus-5-5" }, { id: "gemini-4-neon" }];
    const starting = [profile({ id: 1, name: "high", default: true, note: STARTING_NOTE }), profile({ id: 2, name: "medium" })];
    expect(startingDefault(starting)).toBe(true);
    // Already on it: nothing to do.
    expect(profilePlan(starting, models, "claude")).toEqual({ kind: "none" });
    // Untouched: the workspace moves, onto a new profile or one there.
    expect(profilePlan(starting, models, "google")).toEqual({ kind: "make", name: "antigravity", model: "gemini-4-neon", forBot: false });
    const withGemini = [...starting, profile({ id: 4, name: "gemini", model: "gemini-4-argon" })];
    expect(profilePlan(withGemini, models, "google")).toEqual({ kind: "use", id: 4 });
    // Set by a person (another default, `high` edited since, or a lead profile marked): only the bot's lead.
    const another = [profile({ id: 1, name: "high", note: STARTING_NOTE }), profile({ id: 2, name: "medium" }), profile({ id: 3, name: "opus", default: true })];
    const edited = [profile({ id: 1, name: "high", default: true, note: STARTING_NOTE, updatedAt: "2026-11-20T00:00:00Z" }), profile({ id: 2, name: "medium" })];
    const marked = [...starting, profile({ id: 5, name: "sonnet", lead: true })];
    for (const set of [another, edited, marked]) {
      expect(startingDefault(set)).toBe(false);
      expect(profilePlan(set, models, "google")).toEqual({ kind: "make", name: "antigravity", model: "gemini-4-neon", forBot: true });
      expect(profilePlan([...set, profile({ id: 4, name: "gemini", model: "gemini-4-argon" })], models, "google")).toEqual({ kind: "bot", name: "gemini" });
    }
    // No model of it offered: nothing to run on.
    expect(profilePlan(another, [{ id: "claude-opus-5-5" }], "google")).toBeNull();
  });
});
