// Get started's model: which step is open and how many are left, for both paths; GitHub's way back; a last push and a
// teammate's bot in words; a machine whose claude is logged out.
import { describe, expect, it } from "vitest";
import type { Profile } from "../../../shared/contracts";
import {
  claudeStepOf,
  profilePlan,
  startingDefault,
} from "./model";

/** A profile as profiles_list answers it: Claude at high, set when the workspace began, unless said. */
const profile = (p: Partial<Profile> & Pick<Profile, "id" | "name">): Profile => ({
  default: false,
  effort: "high",
  fast: false,
  model: "claude-opus-5-5",
  updatedAt: "2026-11-18T00:00:00.000Z",
  ...p,
});

describe("the Claude step", () => {
  const facts = { hubKey: false, leadsPlan: null, ready: null } as const;

  it("ticks only once Claude really reaches the leads: a key that works, a computer's login or a person's plan", () => {
    // fleetd's computers alone are no Claude (G1).
    expect(claudeStepOf(facts)).toEqual({ at: "open" });
    expect(claudeStepOf({ ...facts, leadsPlan: "Your plan" })).toEqual({ at: "done", what: "Your plan" });
    expect(claudeStepOf({ ...facts, ready: "devbox" })).toEqual({ at: "done", what: "Logged in on devbox" });
    expect(claudeStepOf({ ...facts, hubKey: "works" })).toEqual({ at: "done", what: "Workspace key" });
    // A saved key reaches leads first, so until it works the step stays open, plan or not.
    expect(claudeStepOf({ ...facts, hubKey: "testing", leadsPlan: "Your plan" })).toEqual({ at: "open", testing: true });
    expect(claudeStepOf({ ...facts, hubKey: { failed: "Claude refused this key." }, leadsPlan: "Your plan" })).toEqual({ at: "open" });
  });
});

describe("the model step", () => {
  it("puts the workspace on the model picked only while its default is the one it started with; else only the new bot", () => {
    const models = [{ id: "claude-opus-5-5" }, { id: "gemini-4-neon" }];
    const starting = [profile({ id: 1, name: "high", default: true }), profile({ id: 2, name: "medium" })];
    expect(startingDefault(starting)).toBe(true);
    // Already on it: nothing to do.
    expect(profilePlan(starting, models, "claude")).toEqual({ kind: "none" });
    // Untouched: the workspace moves, onto a new profile or one there.
    expect(profilePlan(starting, models, "google")).toEqual({ kind: "make", name: "antigravity", model: "gemini-4-neon", forBot: false });
    const withGemini = [...starting, profile({ id: 4, name: "gemini", model: "gemini-4-argon" })];
    expect(profilePlan(withGemini, models, "google")).toEqual({ kind: "use", id: 4 });
    // Set by a person (another default, `high` edited since, or a lead profile marked): only the bot's lead.
    const another = [profile({ id: 1, name: "high" }), profile({ id: 2, name: "medium" }), profile({ id: 3, name: "opus", default: true })];
    const edited = [profile({ id: 1, name: "high", default: true, updatedAt: "2026-11-20T00:00:00Z" }), profile({ id: 2, name: "medium" })];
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
