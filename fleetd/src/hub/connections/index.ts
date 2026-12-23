// The model endpoints a person added, as the hub's other parts reach them: `connections(hub)`, what a launch on one of
// their models carries, and `changed`, which tells every device to read them, the pickers and what's wrong with them
// again.
import { endpointNameOf } from "../../shared/ai_models.ts";
import { connectionModel, type SessionConnection } from "../../shared/connections.ts";
import type { MachineId } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { events } from "../store/events.ts";
import { isoMs } from "../store/time.ts";
import { launchOf, type LaunchRefusal } from "./rules.ts";
import { ConnectionStore } from "./store.ts";
export { endpointName } from "./store.ts";

export const connections = (hub: Hub): ConnectionStore => hub.area("connections", (h) => new ConnectionStore(h.db.conn));

export const changed = (hub: Hub, c: { id: string }, summary: string): void => {
  events(hub).append({ at: isoMs(hub.clock.now()), type: "ai_connections.changed", summary, data: { connectionId: c.id } });
};

/** What a launch on `model` on `machine` carries, or why it can't run there; undefined for a built-in provider's. */
export function launchConnection(hub: Hub, model: string | undefined, machine: MachineId): SessionConnection | LaunchRefusal | undefined {
  const on = model === undefined ? undefined : connectionModel(model);
  if (on === undefined) return undefined;
  const s = connections(hub);
  const c = s.get(on.connectionId);
  return launchOf(on.model, c, s.model(on.connectionId, on.model), c?.sealedOn.some((x) => x.machineId === machine) === true, machine);
}

/** Who serves `model`, by an added endpoint's own name: "Claude", "OpenAI", "Acme". */
export function servedBy(hub: Hub, model: string): string {
  const on = connectionModel(model);
  return (on && connections(hub).get(on.connectionId)?.name) ?? endpointNameOf(model);
}
