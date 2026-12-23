// What a model is called where its provider isn't said beside it (a chip in a message, a preset's line): its name, and
// "Kimi K3 from Acme" for one on an added endpoint when another model on offer has the same name.
import type { AiChipModel } from "./contracts/contracts";

type Named = Pick<AiChipModel, "name" | "connection">;

export const modelLabel = (model: Named, all: readonly Named[]): string =>
  model.connection !== undefined && all.filter((x) => x.name === model.name).length > 1 ? modelFrom(model) : model.name;

/** The same in a plain list, where no heading says whose each model is. */
export const modelFrom = ({ name, connection }: Named): string => (connection === undefined ? name : `${name} from ${connection.name}`);

/** What a search finds a model by: its name, its ID, its endpoint and its maker. */
export const modelWords = ({ model, name, connection }: Named & { model: string }): string =>
  connection === undefined ? `${name} ${model}` : `${name} ${connection.model} ${connection.name} ${connection.maker ?? ""}`;
