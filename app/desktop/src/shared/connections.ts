// How a pick names a model on a connection (an endpoint a person added by address and key), for the hub, the node, the
// apps and fleetd cloud: `@<connection id>/<the endpoint's own model ID>`, wherever a model's ID goes (a pick, a
// profile, a spawn, a launch, a chip). No provider's model ID starts with "@", so nothing has to guess whose a model
// is, and one ID on two endpoints is two different strings. What the endpoint is sent is `model` alone, as it is.
import type { AiChipCatalogOutput, Effort } from "./contracts/contracts";

/** The endpoint's own model ID: what its list says, with slashes, colons and capitals (`accounts/x/models/y#z`). */
const MODEL_ID = /^[A-Za-z0-9._:/@~+=#[\]-]{1,200}$/u;
const REF = /^@([a-z0-9]{8})\/(.+)$/u;

export type ConnectionModelName = { connectionId: string; model: string };

/** `name`'s connection and the endpoint's own model ID; undefined for a model of a built-in provider. */
export function connectionModel(name: string): ConnectionModelName | undefined {
  const [, connectionId = "", model = ""] = REF.exec(name) ?? [];
  return MODEL_ID.test(model) ? { connectionId, model } : undefined;
}

export const isConnectionModel = (name: string | undefined): boolean => name?.startsWith("@") === true;

export const connectionModelName = (connectionId: string, model: string): string => `@${connectionId}/${model}`;

export const validEndpointModelId = (id: string): boolean => MODEL_ID.test(id);

/** A connection where a company is asked for (`AiModel.company`, accounts, reviewers): each is its own. */
export const connectionCompany = (connectionId: string): string => `@${connectionId}`;

/** The connection a company names; undefined for a built-in provider. */
export const companyConnection = (company: string): string | undefined => /^@([a-z0-9]{8})$/u.exec(company)?.[1];

/** An added endpoint the pickers offer a model of (`ai_chip_catalog`: switched on, and a machine online can run it), by its
 * name: with one, Get started's model step is done. */
export const runnableEndpoint = (catalog: AiChipCatalogOutput | undefined): string | undefined => catalog?.models.find((m) => m.connection !== undefined)?.connection?.name;

/** The least context a model needs to work as an agent. */
export const CONTEXT_MIN = 32_000;

/** What a model takes when its endpoint's list names no levels. */
export const UNSAID_LEVELS: readonly Effort[] = ["low", "medium", "high"];

/** The level a pick of a model with `levels` starts at: high, else its highest. A model that takes none: high, unsent. */
export const startLevel = (levels: readonly Effort[]): Effort => (levels.includes("high") ? "high" : (levels.at(-1) ?? "high"));
