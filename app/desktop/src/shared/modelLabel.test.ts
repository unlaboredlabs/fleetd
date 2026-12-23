import { expect, it } from "vitest";
import { modelFrom, modelLabel, modelWords } from "./modelLabel";

const on = (id: string, endpoint: string) => ({ model: `@${id}/moonshotai/kimi-k3`, name: "Kimi K3", connection: { id, name: endpoint, model: "moonshotai/kimi-k3", maker: "Moonshot" } });
const [ACME, ROUTER] = [on("a1b2c3d4", "Acme"), on("e5f6a7b8", "Router")];

it("names the endpoint only where another model has the same name", () => {
  expect(modelLabel(ACME, [ACME])).toBe("Kimi K3");
  expect([ACME, ROUTER].map((m) => modelLabel(m, [ACME, ROUTER]))).toEqual(["Kimi K3 from Acme", "Kimi K3 from Router"]);
  // A built-in company's model keeps its name, whoever else serves it.
  expect(modelLabel({ name: "Kimi K3" }, [{ name: "Kimi K3" }, ACME])).toBe("Kimi K3");
  expect(modelFrom({ name: "Opus 5.6" })).toBe("Opus 5.6");
});

it("is found by its endpoint, its maker and the endpoint's own ID, never by the endpoint's internal one", () => {
  for (const word of ["Kimi", "Acme", "Moonshot", "moonshotai/kimi-k3"]) expect(modelWords(ACME)).toContain(word);
  expect(modelWords(ACME)).not.toContain("a1b2c3d4");
});
