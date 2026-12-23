import { expect, it } from "vitest";
import { pickWords } from "./modelsModel";

const OPUS = { company: "claude" as const, id: "claude-opus-5-6", name: "Opus 5.6", efforts: ["high" as const], defaultEffort: "high" as const };

it("Auto names the model it runs on, and stands alone while no provider lists it", () => {
  const autoLead = { model: OPUS.id };
  expect(pickWords({ autoLead, models: [OPUS] }, "leads", { auto: true })).toBe("Auto · Opus 5.6");
  expect(pickWords({ autoLead, models: [] }, "leads", { auto: true })).toBe("Auto");
});
