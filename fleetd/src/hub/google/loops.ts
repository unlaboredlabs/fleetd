import type { Hub } from "../api/hub.ts";
import { approvals } from "../approvals/index.ts";
import { every } from "../serve/every.ts";
import { aboutCall, allowedOnce, registerLeadCalls } from "./calls.ts";
import { tidyGoogle } from "./index.ts";

const TICK_MS = 60_000;

/** Takes agents' Google calls and their approvals, and ends what a sign-in or a disconnect left open. */
export function start(hub: Hub): void {
  registerLeadCalls(hub);
  approvals(hub).deps.hooks.allowed = (_project, threadId, tool, input, askedAt) => allowedOnce(hub, threadId, tool, input, askedAt);
  approvals(hub).deps.hooks.about = (_project, tool, input) => aboutCall(hub, tool, input);
  every(hub, "google: what is left open", TICK_MS, () => tidyGoogle(hub));
}
