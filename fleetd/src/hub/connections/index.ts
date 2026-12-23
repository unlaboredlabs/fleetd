// The model endpoints a person added, as the hub's other parts reach them: `connections(hub)`, and `changed`, which
// tells every device to read them, the pickers and what's wrong with them again.
import type { Hub } from "../api/hub.ts";
import { events } from "../store/events.ts";
import { isoMs } from "../store/time.ts";
import { ConnectionStore } from "./store.ts";

export const connections = (hub: Hub): ConnectionStore => hub.area("connections", (h) => new ConnectionStore(h.db.conn));

export const changed = (hub: Hub, c: { id: string }, summary: string): void => {
  events(hub).append({ at: isoMs(hub.clock.now()), type: "ai_connections.changed", summary, data: { connectionId: c.id } });
};
