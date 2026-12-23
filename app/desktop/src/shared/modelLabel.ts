// What a model is called, on the desktop and the phone: the name its provider gives it. A model its endpoint's list gives
// no name has its ID as its name; its last part is shown ("kimi-k3" for "accounts/fireworks/models/kimi-k3"), and the
// whole ID where another model of that endpoint in the same list would then look the same. Words only: what is stored
// and sent is always the whole ID.
import { connectionModel } from "./connections";
import type { AiModelConnection } from "./contracts/contracts";

/** A model as any list has it. Its full ID is `model` where there is one (a chip's, an endpoint's own list), else `id`. */
type Named = { name: string; id?: string; model?: string; connection?: AiModelConnection };

const lastPart = (id: string): string => id.slice(id.lastIndexOf("/") + 1) || id;

/** Its endpoint's and its own ID when its list gives it no name; undefined for a model that has one. */
const nameless = (m: Named): { connectionId: string; model: string } | undefined => {
  const on = connectionModel(m.model ?? m.id ?? "");
  return on?.model === m.name ? on : undefined;
};

/** For each list, once: how each endpoint's models look, and whose ID each look is of. */
const looks = new WeakMap<readonly Named[], Map<string, Set<string>>>();
function looksOf(all: readonly Named[]): Map<string, Set<string>> {
  const known = looks.get(all);
  if (known !== undefined) return known;
  const made = new Map<string, Set<string>>();
  for (const m of all) {
    const on = connectionModel(m.model ?? m.id ?? "");
    if (on === undefined) continue;
    const look = `${on.connectionId} ${on.model === m.name ? lastPart(m.name) : m.name}`;
    made.set(look, (made.get(look) ?? new Set()).add(on.model));
  }
  looks.set(all, made);
  return made;
}

/** A model's name in `all`, the list it is shown in. */
export function modelName(model: Named, all: readonly Named[]): string {
  const on = nameless(model);
  if (on === undefined) return model.name;
  const short = lastPart(on.model);
  const same = looksOf(all).get(`${on.connectionId} ${short}`);
  return same === undefined || [...same].every((id) => id === on.model) ? short : on.model;
}

/** What an agent ran on, in its row: the hub's name for `model`, and an ID's last part where that is all it has. */
export function ranName(name: string | undefined, model: string | undefined): string {
  const id = connectionModel(model ?? "")?.model;
  if (id === undefined) return name || model || "";
  // The hub cuts a name at 80 characters.
  return !name || id === name || (name.length === 80 && id.startsWith(name)) ? lastPart(id) : name;
}

/** A row's hint: the whole ID of a model on an endpoint, which its row shows the last part of; undefined for any other. */
export const wholeId = (model: string | undefined): string | undefined => connectionModel(model ?? "")?.model;

/** Its name where its provider isn't said beside it (a chip in a message, a reviewer): "Kimi K3 from Acme" for one on an
 * added endpoint when another model on offer looks the same. */
export const modelLabel = (model: Named, all: readonly Named[]): string =>
  model.connection !== undefined && all.filter((x) => modelName(x, all) === modelName(model, all)).length > 1 ? modelFrom(model, all) : modelName(model, all);

/** The same in a plain list, where no heading says whose each model is. */
export const modelFrom = (model: Named, all: readonly Named[]): string => (model.connection === undefined ? model.name : `${modelName(model, all)} from ${model.connection.name}`);

/** What a search finds a model by: its name, its ID, its endpoint and its maker. */
export const modelWords = ({ model, name, connection }: Named & { model: string }): string =>
  connection === undefined ? `${name} ${model}` : `${name} ${connection.model} ${connection.name} ${connection.maker ?? ""}`;
