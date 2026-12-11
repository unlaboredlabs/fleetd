import type { Hub } from "../api/hub.ts";
import * as author from "./author.ts";
import { run } from "./sessions.ts";

/** Starts this module's loops (Rust: github_app::sessions::run): the orders' tokens renew on every sweep, and each node
 * hears the workspace's commit author as it links. */
export function start(hub: Hub): void {
  run(hub);
  author.start(hub);
}
