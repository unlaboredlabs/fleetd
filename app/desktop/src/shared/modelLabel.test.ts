import { expect, it } from "vitest";
import { modelFrom, modelLabel, modelName, modelWords, ranName } from "./modelLabel";

const on = (id: string, endpoint: string) => ({ model: `@${id}/moonshotai/kimi-k3`, name: "Kimi K3", connection: { id, name: endpoint, model: "moonshotai/kimi-k3", maker: "Moonshot" } });
const [ACME, ROUTER] = [on("a1b2c3d4", "Acme"), on("e5f6a7b8", "Router")];

it("names the endpoint only where another model has the same name", () => {
  expect(modelLabel(ACME, [ACME])).toBe("Kimi K3");
  expect([ACME, ROUTER].map((m) => modelLabel(m, [ACME, ROUTER]))).toEqual(["Kimi K3 from Acme", "Kimi K3 from Router"]);
  // A built-in company's model keeps its name, whoever else serves it.
  expect(modelLabel({ name: "Kimi K3" }, [{ name: "Kimi K3" }, ACME])).toBe("Kimi K3");
  expect(modelFrom({ name: "Opus 5.6" }, [])).toBe("Opus 5.6");
});

it("is found by its endpoint, its maker and the endpoint's own ID, never by the endpoint's internal one", () => {
  for (const word of ["Kimi", "Acme", "Moonshot", "moonshotai/kimi-k3"]) expect(modelWords(ACME)).toContain(word);
  expect(modelWords(ACME)).not.toContain("a1b2c3d4");
});

/** A model its endpoint's list gives no name: the hub names it by its ID. */
const nameless = (id: string, model: string) => ({ model: `@${id}/${model}`, name: model, connection: { id, name: id === "a1b2c3d4" ? "Acme" : "Router", model } });

it("shows the last part of an ID its endpoint gives no name, and still finds it by the whole ID", () => {
  const kimi = nameless("a1b2c3d4", "accounts/acme/models/kimi-k3");
  expect(modelName(kimi, [kimi])).toBe("kimi-k3");
  // An endpoint's own list names its models by `id`, and their full IDs by `model`.
  expect(modelName({ id: kimi.name, model: kimi.model, name: kimi.name }, [])).toBe("kimi-k3");
  // The pickers' lists have the full ID as `id`.
  expect(modelName({ id: kimi.model, name: kimi.name }, [])).toBe("kimi-k3");
  for (const word of ["kimi-k3", "accounts/acme"]) expect(modelWords(kimi)).toContain(word);
  expect(modelName({ model: "claude-opus-5-6", name: "Opus 5.6" }, [])).toBe("Opus 5.6");
  expect(modelName({ model: "cyber/claude-mythos-5-2", name: "cyber/claude-mythos-5-2" }, [])).toBe("cyber/claude-mythos-5-2");
  expect(modelName(nameless("a1b2c3d4", "odd/"), [])).toBe("odd/");
});

it("shows the whole ID where another model of that endpoint would look the same, and only there", () => {
  const [ours, tuned, other] = [nameless("a1b2c3d4", "accounts/acme/models/kimi-k3"), nameless("a1b2c3d4", "accounts/me/models/kimi-k3"), nameless("e5f6a7b8", "moonshotai/kimi-k3")];
  expect([ours, tuned, other].map((m) => modelName(m, [ours, tuned, other]))).toEqual(["accounts/acme/models/kimi-k3", "accounts/me/models/kimi-k3", "kimi-k3"]);
  // One that has that as its name counts too; it keeps its name.
  const named = { ...tuned, name: "kimi-k3" };
  expect([ours, named].map((m) => modelName(m, [ours, named]))).toEqual(["accounts/acme/models/kimi-k3", "kimi-k3"]);
  // The same model twice in a list is one model; two endpoints' stay apart by their names.
  expect(modelName(ours, [ours, { ...ours }])).toBe("kimi-k3");
  expect(modelLabel(ours, [ours, other])).toBe("kimi-k3 from Acme");
});

it("shows an agent's row the last part, and the name once the hub has one", () => {
  const id = "accounts/acme/models/kimi-k3";
  expect([ranName(id, `@a1b2c3d4/${id}`), ranName(undefined, `@a1b2c3d4/${id}`), ranName("Kimi K3", `@a1b2c3d4/${id}`)]).toEqual(["kimi-k3", "kimi-k3", "Kimi K3"]);
  const long = `${"a/".repeat(45)}kimi-k3`;
  expect(ranName(long.slice(0, 80), `@a1b2c3d4/${long}`)).toBe("kimi-k3");
  expect([ranName("Opus 5.6", "claude-opus-5-6"), ranName(undefined, "openai/gpt-6.2-sol"), ranName(undefined, undefined)]).toEqual(["Opus 5.6", "openai/gpt-6.2-sol", ""]);
});
