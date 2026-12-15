// Get started's model: which step is open and how many are left, for both paths; GitHub's way back; a last push and a
// teammate's bot in words; a machine whose claude is logged out.
import { describe, expect, it } from "vitest";
import { claudeStepOf, stepsLeft, stepsOf } from "./model";
import { SAMPLES } from "./samples";

it("keeps GitHub out of a completed no-repo workspace's setup, but counts it for repositories", () => {
  const withoutRepo = { ...SAMPLES.teammate, github: { at: "skipped" } } as const;
  expect(stepsLeft(withoutRepo)).toBe(0);
  expect(stepsOf(withoutRepo)).toEqual(["project"]);
  expect(stepsLeft(SAMPLES.teammate)).toBe(1);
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

