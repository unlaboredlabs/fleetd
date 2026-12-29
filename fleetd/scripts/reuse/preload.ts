// Preloaded by a traced test run (`bun test --preload`): the test file gets mark.ts as its first import, on its own first
// line, so no line moves. Bun runs this after the suite's own preload, so what comes next is the search for the test's modules.
// When all is done it looks at every module there was: of a file imported for its path alone Bun reads nothing but its name.
import { plugin } from "bun";
import { afterAll } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { MARK, SEARCH } from "./trace.ts";

const mark = JSON.stringify(join(import.meta.dir, "mark.ts"));

// A test may put another in its place.
const look = existsSync;
look(SEARCH);
afterAll(() => {
  for (const path of Object.keys(require.cache)) {
    look(path);
    // One imported as `./a.ts?again` is that file too.
    if (path.includes("?")) look(path.slice(0, path.indexOf("?")));
  }
  look(MARK);
});
plugin({
  name: "reuse-mark",
  setup(build) {
    build.onLoad({ filter: new RegExp(`^${Bun.main.replace(/[^\w/]/g, "\\$&")}$`) }, async ({ path }) => ({
      contents: `import ${mark}; ${await Bun.file(path).text()}`,
      loader: path.endsWith("x") ? "tsx" : "ts",
    }));
  },
});
