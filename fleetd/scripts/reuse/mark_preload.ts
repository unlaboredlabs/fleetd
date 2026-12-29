// The first import of a suite's preload (bunfig.toml): every module the preload imports has been found by now, so a folder
// listed after this look, until preload.ts takes the next, is one the preload itself reads (trace.ts). Without a trace it
// is a look at a file that isn't there.
import { existsSync } from "node:fs";
import { MARK } from "./trace.ts";

existsSync(MARK);
