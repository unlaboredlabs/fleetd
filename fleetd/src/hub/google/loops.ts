import type { Hub } from "../api/hub.ts";
import { approvals } from "../approvals/index.ts";
import { every } from "../serve/every.ts";
import { allowedOnce, registerLeadCalls } from "./calls.ts";
import { tidyGoogle } from "./index.ts";

const TICK_MS = 60_000;

/** Takes agents' Google calls and their approvals, and ends what a sign-in or a disconnect left open. */
export function start(hub: Hub): void {
  registerLeadCalls(hub);
  approvals(hub).deps.hooks.allowed = (project, threadId, tool, input, askedAt) => allowedOnce(hub, project, threadId, tool, input, askedAt);
  every(hub, "google: what is left open", TICK_MS, () => tidyGoogle(hub));
}
