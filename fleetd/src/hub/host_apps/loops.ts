import type { Hub } from "../api/hub.ts";
import { scrubbed } from "../host_tokens/rules.ts";
import { every } from "../sweep/index.ts";
import { wire } from "./clients.ts";
import { hostApps } from "./index.ts";

/** A disconnect still to finish is tried again this often: until the host's own read no longer shows the installation. */
export const DISCONNECT_EVERY_MS = 60_000;

/**
 * Starts this module: the orders' tokens get their source and the train each connected host's client, and a
 * disconnect a restart interrupted goes on at once, then every minute.
 */
export function start(hub: Hub): void {
  wire(hub);
  const apps = hostApps(hub);
  void apps.continueDisconnects().catch((error) => console.warn(`git hosts: disconnects not continued: ${scrubbed(String(error))}`));
  every(hub, DISCONNECT_EVERY_MS, () => apps.continueDisconnects());
}
