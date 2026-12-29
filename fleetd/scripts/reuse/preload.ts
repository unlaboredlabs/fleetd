// Preloaded by a traced test run (`bun test --preload`): the test file gets mark.ts as its first import, on its own first
// line, so no line moves.
import { plugin } from "bun";
import { join } from "node:path";

const mark = JSON.stringify(join(import.meta.dir, "mark.ts"));

plugin({
  name: "reuse-mark",
  setup(build) {
    build.onLoad({ filter: new RegExp(`^${Bun.main.replace(/[^\w/]/g, "\\$&")}$`) }, async ({ path }) => ({
      contents: `import ${mark}; ${await Bun.file(path).text()}`,
      loader: path.endsWith("x") ? "tsx" : "ts",
    }));
  },
});
