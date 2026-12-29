// Preloaded by a traced test run (`bun test --preload`): the test file gets mark.ts as its first import, on its own first
// line, so no line moves. Bun runs this after the suite's own preload, so what comes next is the search for the test's modules.
import { plugin } from "bun";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { SEARCH } from "./trace.ts";

const mark = JSON.stringify(join(import.meta.dir, "mark.ts"));

existsSync(SEARCH);
plugin({
  name: "reuse-mark",
  setup(build) {
    build.onLoad({ filter: new RegExp(`^${Bun.main.replace(/[^\w/]/g, "\\$&")}$`) }, async ({ path }) => ({
      contents: `import ${mark}; ${await Bun.file(path).text()}`,
      loader: path.endsWith("x") ? "tsx" : "ts",
    }));
  },
});
