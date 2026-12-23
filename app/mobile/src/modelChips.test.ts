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
