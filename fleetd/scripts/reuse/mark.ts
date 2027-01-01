// The first module a traced test file evaluates (preload.ts puts it there). By then every module the file imports has been
// found, so a folder the test's process lists after this look is one the test itself reads (trace.ts).
import { existsSync } from "node:fs";
import { MARK } from "./trace.ts";

existsSync(MARK);
