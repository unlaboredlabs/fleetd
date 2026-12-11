import { describe, expect, it } from "vitest";
import fixtures from "../../../../fixtures/setup/steps.json" with { type: "json" };
import { isRequiredLeft, requiredLeft, splitSteps, type SetupStep } from "./steps";

/** The hub's own steps (hub/setup's catalog, as the fixtures carry it), read as `read` says. */
const step = (id: string, read: Partial<SetupStep> = {}): SetupStep => {
  const guide = (fixtures.guides as ReadonlyArray<SetupStep>).find((g) => g.id === id);
  if (guide === undefined) throw new Error(`no step ${id}`);
  return { ...guide, ...read };
};

describe("setup steps", () => {
  it("counts what is required as the hub does: not set up, or failing, never a warning", () => {
    expect(isRequiredLeft(step("machines"))).toBe(true);
    expect(isRequiredLeft(step("machines", { status: "look", failing: true }))).toBe(true);
    // A degraded machine warns: agents still run.
    expect(isRequiredLeft(step("machines", { status: "look" }))).toBe(false);
    expect(isRequiredLeft(step("machines", { status: "done" }))).toBe(false);
    // Optional and "before" steps never hold agents back.
    expect(isRequiredLeft(step("github", { status: "look", failing: true }))).toBe(false);
    expect(requiredLeft([step("address", { status: "done" }), step("machines"), step("claude"), step("people")])).toBe(2);
    // The fixtures agree with the hub's count.
    for (const [name, scenario] of Object.entries(fixtures.scenarios)) {
      const steps = Object.entries(scenario.list).map(([id, read]) => step(id, read as Partial<SetupStep>));
      expect(requiredLeft(steps), name).toBe(scenario.requiredLeft);
    }
  });

  it("walks a model and GitHub, and a workspace step only while it keeps agents from running", () => {
    const ids = (list: ReadonlyArray<SetupStep>) => list.map((st) => st.id);
    // The address only this machine reaches warns, and a machine that takes agents is done: neither is a step to walk.
    const walked = splitSteps([step("address", { status: "look" }), step("machines", { status: "done" }), step("claude"), step("github"), step("people")]);
    expect(ids(walked.main)).toEqual(["claude", "github"]);
    expect(ids(walked.more)).toEqual(["address", "machines", "people"]);
    // No machine yet: agents can't run, so it is walked, in the hub's order.
    expect(ids(splitSteps([step("machines"), step("claude"), step("github")]).main)).toEqual(["machines", "claude", "github"]);
  });
});
