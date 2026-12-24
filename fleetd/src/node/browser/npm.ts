import { join } from "node:path";
import { toolEnv } from "./nodejs.ts";

/** Where the npm runs that fetch fleetd's own tools keep their cache: beside those tools, so uninstalling fleetd takes
 * it too, never in the person's ~/.npm. */
export const npmCacheDir = (home: string) => join(home, "browser", "npm-cache");

/** The environment of those runs, fleetd's own Node.js first where the machine had none. */
export const npmEnv = (home: string): Record<string, string | undefined> => ({ ...toolEnv(), npm_config_cache: npmCacheDir(home) });
