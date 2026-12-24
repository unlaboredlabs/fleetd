// The names of agents and orders the board no longer has (History, an old chat): every one asked in the same moment goes
// in one names_get, where each used to be a task_get or order_get of its own (275 calls for one open of History).
import { useQuery } from "@tanstack/react-query";
import type { NameOf } from "../../../shared/contracts";
import { useData, useDataLayer } from "../../src/data/react";
import { callKey, CallError, type DataLayer } from "../../src/data/queries";

/** The workspace serves names_get. */
export const NAMES_FEATURE = "names";
/** The most ids names_get takes at once. */
export const NAMES_MAX = 500;

interface Waiting {
  readonly resolve: (name: NameOf | null) => void;
  readonly reject: (error: unknown) => void;
}

const waiting = new WeakMap<DataLayer, Map<string, Waiting[]>>();

/** `id`'s name, asked with every other id of the same task; null when the workspace has none to give. */
export const nameOf = (layer: DataLayer, id: string): Promise<NameOf | null> =>
  new Promise((resolve, reject) => {
    let batch = waiting.get(layer);
    if (batch === undefined) {
      const opened = new Map<string, Waiting[]>();
      batch = opened;
      waiting.set(layer, opened);
      setTimeout(() => {
        waiting.delete(layer);
        const ids = [...opened.keys()];
        for (let i = 0; i < ids.length; i += NAMES_MAX) void ask(layer, ids.slice(i, i + NAMES_MAX), opened);
      }, 0);
    }
    batch.set(id, [...(batch.get(id) ?? []), { resolve, reject }]);
  });

const ask = async (layer: DataLayer, ids: readonly string[], batch: ReadonlyMap<string, readonly Waiting[]>): Promise<void> => {
  const each = (fn: (w: Waiting, id: string) => void) => ids.forEach((id) => batch.get(id)?.forEach((w) => fn(w, id)));
  try {
    const out = await layer.call("names_get", { ids: [...ids] });
    if (!out.ok) throw new CallError(out.error);
    const names = new Map(out.output.names.map((n) => [n.id, n]));
    each((w, id) => w.resolve(names.get(id) ?? null));
  } catch (error) {
    each((w) => w.reject(error));
  }
};

/** `id`'s name as the workspace has it; undefined while it is read, null when it has none. */
export const useName = (id: string): NameOf | null | undefined => {
  const layer = useDataLayer();
  const live = useData((s) => s.fresh && s.hub.phase === "live");
  return useQuery({ queryKey: callKey("names_get", { ids: [id] }), queryFn: () => nameOf(layer, id), enabled: live }).data;
};
