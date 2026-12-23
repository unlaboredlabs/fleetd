import { expect, it } from "vitest";
import type { AiModel } from "../../../shared/contracts";
import { companyOfPin, groupName, groupOf, nameOf, pickOf, pickWords } from "./modelsModel";

const OPUS = { company: "claude" as const, id: "claude-opus-5-6", name: "Opus 5.6", efforts: ["high" as const], defaultEffort: "high" as const };

it("Auto names the model it runs on, and stands alone while no provider lists it", () => {
  const autoLead = { model: OPUS.id };
  expect(pickWords({ autoLead, models: [OPUS] }, "leads", { auto: true })).toBe("Auto · Opus 5.6");
  expect(pickWords({ autoLead, models: [] }, "leads", { auto: true })).toBe("Auto");
});

const kimi = (id: string, endpoint: string): AiModel => ({ company: `@${id}`, id: `@${id}/moonshotai/kimi-k3`, name: "Kimi K3", efforts: ["low", "high"], defaultEffort: "high", connection: { id, name: endpoint, model: "moonshotai/kimi-k3" } });

it("a model on an endpoint is that endpoint's, whatever company its ID names", () => {
  const [acme, router] = [kimi("a1b2c3d4", "Acme"), kimi("e5f6a7b8", "Router")];
  expect(groupOf(acme)).not.toBe(groupOf(router));
  expect([acme, router, OPUS].map(groupName)).toEqual(["Acme", "Router", "Claude"]);
  expect(companyOfPin("@a1b2c3d4/openai/gpt-6.2-sol")).toBe("@a1b2c3d4");
  expect(companyOfPin("@a1b2c3d4/anthropic/claude-opus-5-6")).toBe("@a1b2c3d4");
  expect(companyOfPin("openai/gpt-6.2-sol")).toBe("openai");
  // A pin the hub no longer lists reads as the endpoint's own ID, never with the endpoint's internal one.
  expect(nameOf([], { model: "@a1b2c3d4/moonshotai/kimi-k3" })).toBe("moonshotai/kimi-k3");
});

it("picks an endpoint's model by its whole ID, one that ends like a speed too", () => {
  const odd: AiModel = { ...kimi("a1b2c3d4", "Acme"), id: "@a1b2c3d4/acme/tuned+fast", name: "Tuned" };
  expect(pickOf(odd.id, [odd], undefined)).toEqual({ model: odd.id, reasoning: "high" });
  expect(pickOf(kimi("e5f6a7b8", "Router").id, [kimi("e5f6a7b8", "Router")], { model: "claude-opus-5-6", reasoning: "medium" })).toEqual({ model: "@e5f6a7b8/moonshotai/kimi-k3", reasoning: "low" });
});
