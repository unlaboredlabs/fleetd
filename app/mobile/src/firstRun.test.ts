import { expect, it } from "vitest";
import type { AiChipCatalogOutput, OpenaiStatusOutput } from "../../desktop/src/shared/contracts";
import { firstRunSteps, providersConnected, type ProviderReads } from "./firstRun";

const catalog = (...models: object[]) => ({ models }) as AiChipCatalogOutput;
const KIMI = { model: "@a1b2c3d4/moonshotai/kimi-k3", name: "Kimi K3", efforts: [], speeds: [], connection: { id: "a1b2c3d4", name: "Acme", model: "moonshotai/kimi-k3" } };
const OPUS = { model: "claude-opus-5-5", name: "Opus 5.5", efforts: [], speeds: [] };

it.each<[string, ProviderReads, boolean]>([
  ["an added endpoint alone", { catalog: catalog(KIMI) }, true],
  ["an endpoint with no model the pickers offer", { catalog: catalog() }, false],
  ["the built-in models alone, with no provider connected", { catalog: catalog(OPUS) }, false],
  ["a provider alone", { openai: { keyIn: [], teamKey: {} } as unknown as OpenaiStatusOutput, catalog: catalog(OPUS) }, true],
  ["nothing that could be read", {}, false],
])("the first run's model step, with %s", (_name, reads, done) => {
  expect(firstRunSteps(null, providersConnected(reads)).find((s) => s.id === "provider")!.done).toBe(done);
});
