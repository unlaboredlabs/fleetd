// Connections' sheet: a chunk of its own, loaded as its button is reached (preloadOnReach) or when it first opens.
import { preloadable } from "../../ui";

export const ConnectionsSheet = preloadable(() => import("./ConnectionsSheet").then((m) => m.ConnectionsSheet));
