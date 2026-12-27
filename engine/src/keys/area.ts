// A team's keys (the hub's hub/auth): stored as their hash, checked inside the team's own transaction on every
// request, with their last-used time. The work is in ./index.ts. No tool of the hub's makes or lists keys (that is
// `fleetd hub key` on the hub's machine): people's devices are paired (pair) and listed with their people (people).
import type { Area } from "../area.ts";

export const area: Area = { name: "keys" };
