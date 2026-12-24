// New bot's window: a chunk of its own, loaded as its button is reached (preloadOnReach) or when it first opens.
import { preloadable } from "../../ui";

export const AddProjectScreen = preloadable(() => import("./AddProjectScreen").then((m) => m.AddProjectScreen));
