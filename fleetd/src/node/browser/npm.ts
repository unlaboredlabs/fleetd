import { join } from "node:path";

/** Where the npm runs that fetch fleetd's own tools keep their cache: beside those tools, so uninstalling fleetd takes
 * it too, never in the person's ~/.npm. */
export const npmCacheDir = (home: string) => join(home, "browser", "npm-cache");

/** The environment of those runs. */
export const npmEnv = (home: string): Record<string, string | undefined> => ({ ...process.env, npm_config_cache: npmCacheDir(home) });
