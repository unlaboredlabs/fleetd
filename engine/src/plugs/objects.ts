// The folders of a team's objects that aren't its own files, where the host service keeps things of its own beside
// them (src/artifacts/objects.ts): plugs as in ../plugs.ts, whose rules hold here too.
import { plug } from "../plugs.ts";

/** The folders the host service keeps copies and caches of its own in, each ending in `/`: a team's storage counts none of them. */
export const uncountedFolders = plug((): readonly string[] => []);

/** The folders of its copies of sessions' work, as a Postgres pattern: a write cut off in one is settled by `settleCopies`. The usual one matches none. */
export const copyFolders = plug((): string => "^$");
