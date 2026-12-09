import type { Hub } from "../api/hub.ts";
import { start as startVault } from "../vault/loops.ts";
import * as lifecycle from "./lifecycle.ts";
import { moveGuides } from "./picks.ts";
import { tellOnce } from "../hosted_gone/index.ts";

/** Starts this module's loops (Rust: projects::order_env::run), and the vault's, whose variables are the projects'. */
export function start(hub: Hub): void {
  lifecycle.start(hub);
  // Which profile for what, left by the ai_picks migration, goes to Instructions under "Models" once.
  try {
    const moved = moveGuides(hub);
    if (moved > 0) console.log(`${new Date().toISOString()} INFO moved ${moved} Which profile for what text(s) to Instructions under "Models"`);
  } catch (error) {
    console.warn("models: Which profile for what was not moved to Instructions:", error);
  }
  // The bots fleetd's removal of hosted sandboxes and local VMs touched hear it once in their chat (W760).
  try {
    const told = tellOnce(hub);
    if (told) console.log(`${new Date().toISOString()} INFO told ${told} bot(s) in their chat that their agents' computer changed`);
  } catch (error) {
    console.warn("hosted_gone: the bots weren't told:", error);
  }
  startVault(hub);
}
