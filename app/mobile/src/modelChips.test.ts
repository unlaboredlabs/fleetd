import { expect, it } from "vitest";
import type { AiChipModel } from "./desktop";
import { choices } from "./modelChips";

const kimi = (id: string, name: string): AiChipModel => ({ model: `@${id}/moonshotai/kimi-k3`, name: "Kimi K3", efforts: [], speeds: [], connection: { id, name, model: "moonshotai/kimi-k3", maker: "Moonshot" } });
const models: AiChipModel[] = [{ model: "claude-opus-5-6", name: "Opus 5.6", efforts: [], speeds: [] }, kimi("a1b2c3d4", "Acme"), kimi("e5f6a7b8", "Router")];
const found = (query: string) => choices({ models, presets: [] }, { kind: "model" }, query).map((c) => [c.group, c.label]);

it("lists an endpoint's models under its name, and finds them by it, their maker or their own ID", () => {
  expect(found("")).toEqual([["Models", "Opus 5.6"], ["Acme", "Kimi K3"], ["Router", "Kimi K3"]]);
  expect(found("router")).toEqual([["Router", "Kimi K3"]]);
  expect(found("moonshot")).toHaveLength(2);
  expect(found("moonshotai/kimi")).toHaveLength(2);
});

it("writes whose a model is into the message only where two read the same", () => {
  const text = (all: AiChipModel[]) => choices({ models: all, presets: [] }, { kind: "model" }, "acme").map((c) => (c.next?.kind === "insert" ? c.next.text : undefined));
  expect(text(models)).toEqual(["Kimi K3 from Acme"]);
  expect(text(models.slice(0, 2))).toEqual(["Kimi K3"]);
});

it("shows a model without a name by its ID's last part, and still picks and finds it by the whole ID", () => {
  const model = "accounts/acme/models/glm-5p3";
  const glm: AiChipModel = { model: `@a1b2c3d4/${model}`, name: model, efforts: [], speeds: [], connection: { id: "a1b2c3d4", name: "Acme", model } };
  const rows = choices({ models: [...models, glm], presets: [] }, { kind: "model" }, "accounts/acme");
  expect(rows.map((c) => c.label)).toEqual(["glm-5p3"]);
  expect(rows[0]?.next).toEqual({ kind: "insert", pick: { model: glm.model }, text: "glm-5p3" });
});
